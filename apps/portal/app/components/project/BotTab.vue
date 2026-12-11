<script setup lang="ts">
import type { ProjectBotBindCode, ProjectBotSettings, ProjectBotView } from '@yoda/shared'
import { PROJECT_BOT_GREETING_MAX, PROJECT_BOT_NAME_MAX } from '@yoda/shared'
import { avatarProblem, fileBase64, oaCheckKey, shortGroupId, tgCheckKey } from '~/utils/projectBots'

/**
 * บอทโครงการ (1.72.0): the project's own assistant. Members see it and open its chat; the project's PM or an admin
 * turns it on, names it, and chooses where it answers (the web, LINE and Telegram groups bound to the project, the
 * project's own LINE Official Account or Telegram bot). Their credentials are an administrator's (PR #152 review),
 * write-only and need a recent sign-in.
 */
const props = defineProps<{ projectId: string }>()
const emit = defineEmits<{ changed: [view: ProjectBotView] }>()
const { t } = useI18n()
const { dateTime } = useDateFormat()
const api = useApi()
const router = useRouter()

const view = ref<ProjectBotView | null>(null)
const loadError = ref<unknown>(null)
const error = ref('')
const saved = ref(false)
const busy = ref(false)
const form = reactive({ enabled: false, displayName: '', greeting: '', web: true, lineGroups: true, lineOa: false, telegramGroups: true, telegramBot: false })

function fill(v: ProjectBotView) {
  view.value = v
  Object.assign(form, { enabled: v.enabled, displayName: v.displayName ?? '', greeting: v.greeting ?? '', ...v.channels })
  emit('changed', v)
}

async function load() {
  try {
    fill(await api<ProjectBotView>(`/projects/${props.projectId}/bot`))
    loadError.value = null
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)

const dirty = computed(() => {
  const v = view.value
  if (!v) return false
  return form.enabled !== v.enabled || form.displayName.trim() !== (v.displayName ?? '') || form.greeting.trim() !== (v.greeting ?? '')
    || (['web', 'lineGroups', 'lineOa', 'telegramGroups', 'telegramBot'] as const).some(k => form[k] !== v.channels[k])
})

async function run(fn: () => Promise<ProjectBotView | void>) {
  busy.value = true
  error.value = ''
  saved.value = false
  try {
    const v = await fn()
    if (v) fill(v)
    saved.value = true
  } catch (e) {
    const d = (e as { data?: { error?: string; reason?: string } }).data
    if (d?.error === 'reauth_required') reauth.value = true
    // Telegram refused the token (or could not be reached): say which.
    else if (d?.reason?.startsWith('telegram_')) error.value = t(`bot.telegram.check.${tgCheckKey(d.reason.slice('telegram_'.length))}`, { name: '', username: '', code: d.reason })
    else error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

function save() {
  const body: ProjectBotSettings = {
    enabled: form.enabled,
    displayName: form.displayName.trim() || null,
    greeting: form.greeting.trim() || null,
    web: form.web,
    lineGroups: form.lineGroups,
    lineOa: form.lineOa,
    telegramGroups: form.telegramGroups,
    telegramBot: form.telegramBot,
  }
  return run(() => api<ProjectBotView>(`/projects/${props.projectId}/bot`, { method: 'PUT', body }))
}

// --- Avatar ---
const fileInput = ref<HTMLInputElement | null>(null)
async function onAvatar(ev: Event) {
  const file = (ev.target as HTMLInputElement).files?.[0]
  ;(ev.target as HTMLInputElement).value = ''
  if (!file) return
  const problem = avatarProblem(file)
  if (problem) {
    error.value = t(`bot.avatar.${problem}`)
    return
  }
  await run(async () => api<ProjectBotView>(`/projects/${props.projectId}/bot/avatar`, { method: 'PUT', body: { contentType: file.type, dataBase64: await fileBase64(file) } }))
}
const removeAvatar = () => run(() => api<ProjectBotView>(`/projects/${props.projectId}/bot/avatar`, { method: 'DELETE' }))

// --- LINE groups ---
const bindCode = ref<ProjectBotBindCode | null>(null)
const makeCode = () => run(async () => {
  bindCode.value = await api<ProjectBotBindCode>(`/projects/${props.projectId}/bot/bind-code`, { method: 'POST' })
})
const unbinding = ref<string | null>(null)
async function unbind() {
  const id = unbinding.value
  unbinding.value = null
  if (id) await run(() => api<ProjectBotView>(`/projects/${props.projectId}/bot/groups/${encodeURIComponent(id)}`, { method: 'DELETE' }))
}

// --- The project's own LINE OA ---
const secret = ref('')
const token = ref('')
const reauth = ref(false)
const saveOa = () => run(async () => {
  const body: Record<string, string> = {}
  if (secret.value.trim()) body.channelSecret = secret.value.trim()
  if (token.value.trim()) body.channelAccessToken = token.value.trim()
  const v = await api<ProjectBotView>(`/projects/${props.projectId}/bot/line-oa`, { method: 'PUT', body })
  secret.value = ''
  token.value = ''
  return v
})
const clearingOa = ref(false)
async function clearOa() {
  clearingOa.value = false
  await run(() => api<ProjectBotView>(`/projects/${props.projectId}/bot/line-oa`, { method: 'PUT', body: { channelSecret: null, channelAccessToken: null } }))
}

// --- The project's own Telegram bot ---
/** Its managers' view of it (null for everyone else). */
const tg = computed(() => view.value?.telegram ?? null)
const tgToken = ref('')
const saveTelegram = () => run(async () => {
  const v = await api<ProjectBotView>(`/projects/${props.projectId}/bot/telegram`, { method: 'PUT', body: { botToken: tgToken.value.trim() } })
  tgToken.value = ''
  return v
})
const recheckTelegram = () => run(() => api<ProjectBotView>(`/projects/${props.projectId}/bot/telegram/check`, { method: 'POST' }))
const clearingTg = ref(false)
async function clearTelegram() {
  clearingTg.value = false
  await run(() => api<ProjectBotView>(`/projects/${props.projectId}/bot/telegram`, { method: 'PUT', body: { botToken: null } }))
}

/** The groups card covers the channels whose groups are on. */
const groupsOn = computed(() => !!view.value?.enabled && (view.value.channels.lineGroups || view.value.channels.telegramGroups))
const groupsTitle = computed(() => {
  const c = view.value?.channels
  if (c?.lineGroups && c.telegramGroups) return t('bot.groups.titleBoth')
  return c?.telegramGroups ? t('bot.groups.titleTelegram') : t('bot.groups.title')
})
const groupCount = (channel: 'line' | 'telegram') => view.value?.groups.filter(g => g.channel === channel).length ?? 0

const openChat = () => router.push({ path: '/chat', query: { bot: props.projectId } })
</script>

<template>
  <div data-testid="bot-tab">
    <ErrorState v-if="loadError && !view" :error="loadError" @retry="load" />
    <SkeletonDetail v-else-if="!view" quiet />
    <template v-else>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4" closable data-testid="bot-error" @click:close="error = ''">{{ error }}</v-alert>

      <v-card class="mb-4" data-testid="bot-card">
        <div class="bot-head">
          <ProjectBotAvatar :name="view.name" :url="view.avatarUrl" :size="56" />
          <div class="bot-head__text">
            <div class="d-flex align-center flex-wrap ga-2">
              <h2 class="text-h6 ma-0" data-testid="bot-name">{{ view.name }}</h2>
              <v-chip size="small" :color="view.enabled ? 'success' : undefined" variant="tonal" :prepend-icon="view.enabled ? 'mdi-check-circle-outline' : 'mdi-pause-circle-outline'" data-testid="bot-state">
                {{ view.enabled ? t('bot.on') : t('bot.off') }}
              </v-chip>
            </div>
            <p class="text-body-2 text-medium-emphasis mb-0 mt-1">{{ t('bot.about', { project: view.projectName }) }}</p>
            <div v-if="view.enabled" class="d-flex flex-wrap ga-1 mt-2" data-testid="bot-channels">
              <v-chip v-if="view.channels.web" size="x-small" variant="outlined" prepend-icon="mdi-monitor">{{ t('bot.channel.web') }}</v-chip>
              <v-chip v-if="view.channels.lineGroups" size="x-small" variant="outlined" prepend-icon="mdi-account-group-outline">{{ t('bot.channel.lineGroups', { n: groupCount('line') }) }}</v-chip>
              <v-chip v-if="view.channels.lineOa" size="x-small" variant="outlined" prepend-icon="mdi-message-badge-outline">{{ t('bot.channel.lineOa') }}</v-chip>
              <v-chip v-if="view.channels.telegramGroups" size="x-small" variant="outlined" prepend-icon="mdi-account-group-outline">{{ t('bot.channel.telegramGroups', { n: groupCount('telegram') }) }}</v-chip>
              <v-chip v-if="view.channels.telegramBot" size="x-small" variant="outlined" prepend-icon="mdi-send-outline">{{ t('bot.channel.telegramBot') }}</v-chip>
            </div>
          </div>
          <v-btn v-if="view.canChat" color="primary" variant="flat" prepend-icon="mdi-chat-outline" data-testid="bot-open-chat" @click="openChat">{{ t('bot.openChat') }}</v-btn>
        </div>
        <v-alert v-if="view.noAi" type="warning" variant="tonal" density="compact" class="mx-4 mb-4" data-testid="bot-no-ai">{{ t('bot.noAi') }}</v-alert>
        <v-alert v-else-if="view.archived" type="info" variant="tonal" density="compact" class="mx-4 mb-4">{{ t('bot.archived') }}</v-alert>
        <v-alert v-else-if="!view.enabled && !view.canManage" type="info" variant="tonal" density="compact" class="mx-4 mb-4" data-testid="bot-off-note">{{ t('bot.offNote') }}</v-alert>
        <p class="text-caption text-medium-emphasis px-4 pb-4 mb-0">{{ t('bot.rights') }}</p>
      </v-card>

      <v-card v-if="view.canManage" class="mb-4" data-testid="bot-settings">
        <div class="card-head"><h2>{{ t('bot.settings') }}</h2></div>
        <div class="card-body">
          <div class="bot-grid">
            <div class="text-body-2 font-weight-medium">{{ t('bot.enabled') }}</div>
            <v-switch v-model="form.enabled" :label="t('bot.enabledLabel')" color="primary" inset hide-details data-testid="bot-enabled" />

            <div class="text-body-2 font-weight-medium">{{ t('bot.displayName') }}</div>
            <v-text-field v-model="form.displayName" :placeholder="view.projectName" :hint="t('bot.displayNameHint')" persistent-hint :maxlength="PROJECT_BOT_NAME_MAX" counter variant="outlined" density="comfortable" data-testid="bot-display-name" />

            <div class="text-body-2 font-weight-medium">{{ t('bot.avatar.label') }}</div>
            <div class="d-flex align-center flex-wrap ga-3">
              <ProjectBotAvatar :name="form.displayName.trim() || view.projectName" :url="view.avatarUrl" :size="40" />
              <v-btn variant="outlined" size="small" prepend-icon="mdi-image-outline" :disabled="busy" data-testid="bot-avatar-pick" @click="fileInput?.click()">{{ t('bot.avatar.pick') }}</v-btn>
              <v-btn v-if="view.avatarUrl" variant="text" size="small" :disabled="busy" data-testid="bot-avatar-remove" @click="removeAvatar">{{ t('bot.avatar.remove') }}</v-btn>
              <span class="text-caption text-medium-emphasis">{{ t('bot.avatar.hint') }}</span>
              <input ref="fileInput" type="file" accept="image/png,image/jpeg,image/webp" class="d-none" data-testid="bot-avatar-input" @change="onAvatar">
            </div>

            <div class="text-body-2 font-weight-medium">{{ t('bot.greeting') }}</div>
            <v-textarea v-model="form.greeting" :placeholder="t('bot.greetingPlaceholder')" :hint="t('bot.greetingHint')" persistent-hint rows="2" auto-grow :maxlength="PROJECT_BOT_GREETING_MAX" counter variant="outlined" density="comfortable" data-testid="bot-greeting" />

            <div class="text-body-2 font-weight-medium">{{ t('bot.channels') }}</div>
            <div>
              <CheckRow v-model="form.web" data-testid="bot-web">{{ t('bot.channel.webLabel') }}<template #description>{{ t('bot.channel.webHint') }}</template></CheckRow>
              <CheckRow v-model="form.lineGroups" data-testid="bot-line-groups">{{ t('bot.channel.lineGroupsLabel') }}<template #description>{{ t('bot.channel.lineGroupsHint') }}</template></CheckRow>
              <CheckRow v-model="form.lineOa" data-testid="bot-line-oa">{{ t('bot.channel.lineOaLabel') }}<template #description>{{ t('bot.channel.lineOaHint') }}</template></CheckRow>
              <CheckRow v-model="form.telegramGroups" data-testid="bot-telegram-groups">{{ t('bot.channel.telegramGroupsLabel') }}<template #description>{{ t('bot.channel.telegramGroupsHint') }}</template></CheckRow>
              <CheckRow v-model="form.telegramBot" data-testid="bot-telegram-bot">{{ t('bot.channel.telegramBotLabel') }}<template #description>{{ t('bot.channel.telegramBotHint') }}</template></CheckRow>
            </div>
          </div>
          <div class="d-flex align-center ga-3 mt-4">
            <v-btn color="primary" variant="flat" :loading="busy" :disabled="!dirty" data-testid="bot-save" @click="save">{{ t('common.save') }}</v-btn>
            <span v-if="saved && !dirty" class="text-caption text-success" data-testid="bot-saved"><v-icon icon="mdi-check" size="16" /> {{ t('bot.saved') }}</span>
          </div>
        </div>
      </v-card>

      <v-card v-if="groupsOn" class="mb-4" data-testid="bot-groups">
        <div class="card-head"><h2>{{ groupsTitle }}</h2></div>
        <div class="card-body">
          <template v-if="view.channels.lineGroups">
            <div v-if="view.channels.telegramGroups" class="text-subtitle-2 mb-1">{{ t('bot.groups.line') }}</div>
            <v-alert v-if="!view.lineAvailable" type="info" variant="tonal" density="compact" class="mb-3" data-testid="bot-line-unavailable">{{ t('bot.groups.unavailable') }}</v-alert>
            <ol class="bot-steps text-body-2">
              <li>{{ t('bot.groups.step1') }}</li>
              <li><i18n-t keypath="bot.groups.step2" tag="span"><template #cmd><code>/bind {{ view.projectName }}</code></template></i18n-t></li>
              <li>{{ t('bot.groups.step3') }}</li>
            </ol>
          </template>
          <template v-if="view.channels.telegramGroups">
            <div v-if="view.channels.lineGroups" class="text-subtitle-2 mb-1">{{ t('bot.groups.telegram') }}</div>
            <v-alert v-if="!view.telegramAvailable" type="info" variant="tonal" density="compact" class="mb-3" data-testid="bot-telegram-unavailable">{{ t('bot.groups.telegramUnavailable') }}</v-alert>
            <ol class="bot-steps text-body-2" data-testid="bot-telegram-steps">
              <li><i18n-t keypath="bot.groups.tgStep1" tag="span"><template #bot><code>{{ view.telegramUsername ? `@${view.telegramUsername}` : 'Yoda' }}</code></template></i18n-t></li>
              <li><i18n-t keypath="bot.groups.tgStep2" tag="span"><template #cmd><code>/bind {{ view.projectName }}</code></template></i18n-t></li>
              <li>{{ t('bot.groups.tgStep3') }}</li>
            </ol>
          </template>
          <div v-if="view.canManage" class="d-flex align-center flex-wrap ga-3 mb-3">
            <v-btn variant="outlined" size="small" prepend-icon="mdi-key-outline" :loading="busy && !bindCode" data-testid="bot-bind-code" @click="makeCode">{{ t('bot.groups.code') }}</v-btn>
            <template v-if="bindCode">
              <code class="bot-code" data-testid="bot-bind-code-value">{{ bindCode.code }}</code>
              <span class="text-caption text-medium-emphasis">{{ t('bot.groups.codeHint', { at: dateTime(bindCode.expiresAt) }) }}</span>
            </template>
          </div>
          <p v-if="!view.groups.length" class="text-body-2 text-medium-emphasis mb-0" data-testid="bot-groups-none">{{ t('bot.groups.none') }}</p>
          <v-list v-else density="compact" class="py-0" data-testid="bot-groups-list">
            <v-list-item v-for="g in view.groups" :key="g.groupId" prepend-icon="mdi-account-group-outline" class="px-0">
              <v-list-item-title>
                {{ g.name ?? t('bot.groups.unnamed', { id: shortGroupId(g.groupId) }) }}
                <v-chip size="x-small" variant="tonal" class="ml-1" :data-testid="`bot-group-channel-${g.channel}`">{{ t(`bot.groups.${g.channel}`) }}</v-chip>
              </v-list-item-title>
              <v-list-item-subtitle>{{ t('bot.groups.boundBy', { name: g.boundBy ?? '—', at: dateTime(g.boundAt) }) }}</v-list-item-subtitle>
              <template v-if="view.canManage" #append>
                <v-btn variant="text" size="small" color="error" data-testid="bot-unbind" @click="unbinding = g.groupId">{{ t('bot.groups.unbind') }}</v-btn>
              </template>
            </v-list-item>
          </v-list>
        </div>
      </v-card>

      <v-card v-if="view.canManage && view.oa && form.lineOa" class="mb-4" data-testid="bot-oa">
        <div class="card-head"><h2>{{ t('bot.oa.title') }}</h2></div>
        <div class="card-body">
          <p class="text-body-2 text-medium-emphasis mt-0">{{ t('bot.oa.about') }}</p>
          <div class="d-flex flex-wrap ga-2 mb-3" data-testid="bot-oa-status">
            <v-chip size="small" variant="tonal" :color="view.oa.secretSet ? 'success' : undefined" :prepend-icon="view.oa.secretSet ? 'mdi-lock-check-outline' : 'mdi-lock-open-outline'">{{ view.oa.secretSet ? t('bot.oa.secretSet') : t('bot.oa.secretNotSet') }}</v-chip>
            <v-chip size="small" variant="tonal" :color="view.oa.tokenSet ? 'success' : undefined" :prepend-icon="view.oa.tokenSet ? 'mdi-lock-check-outline' : 'mdi-lock-open-outline'">{{ view.oa.tokenSet ? t('bot.oa.tokenSet') : t('bot.oa.tokenNotSet') }}</v-chip>
            <v-chip v-if="view.oa.checkResult" size="small" variant="tonal" :color="view.oa.checkResult === 'ok' ? 'success' : 'error'" data-testid="bot-oa-check">
              {{ t(`bot.oa.check.${oaCheckKey(view.oa.checkResult)}`, { name: view.oa.displayName ?? '', id: view.oa.basicId ?? '', code: view.oa.checkResult }) }}
            </v-chip>
          </div>
          <v-alert v-if="view.oa.unreadable" type="warning" variant="tonal" density="compact" class="mb-3">{{ t('bot.oa.unreadable') }}</v-alert>
          <!-- The credentials are an administrator's (PR #152 review): a PM sees their status only. -->
          <v-alert v-if="!view.canSetCredentials" type="info" variant="tonal" density="compact" class="mb-3" data-testid="bot-oa-admin-only">{{ t('bot.oa.adminOnly') }}</v-alert>
          <template v-else>
          <div class="bot-oa-fields">
            <v-text-field v-model="secret" type="password" autocomplete="off" :label="t('bot.oa.secret')" :placeholder="view.oa.secretSet ? t('bot.oa.keep') : ''" variant="outlined" density="comfortable" hide-details data-testid="bot-oa-secret" />
            <v-text-field v-model="token" type="password" autocomplete="off" :label="t('bot.oa.token')" :placeholder="view.oa.tokenSet ? t('bot.oa.keep') : ''" variant="outlined" density="comfortable" hide-details data-testid="bot-oa-token" />
          </div>
          <p class="text-caption text-medium-emphasis mt-2 mb-3">{{ t('bot.oa.writeOnly') }}</p>
          <div class="d-flex align-center flex-wrap ga-3 mb-4">
            <v-btn color="primary" variant="flat" :loading="busy" :disabled="!secret.trim() && !token.trim()" data-testid="bot-oa-save" @click="saveOa">{{ t('bot.oa.save') }}</v-btn>
            <v-btn v-if="view.oa.secretSet || view.oa.tokenSet" variant="text" color="error" :disabled="busy" data-testid="bot-oa-clear" @click="clearingOa = true">{{ t('bot.oa.clear') }}</v-btn>
          </div>
          </template>
          <SettingsCopyField v-if="view.oa.webhookUrl" :label="t('bot.oa.webhook')" :value="view.oa.webhookUrl" testid="bot-oa-webhook" />
          <ol class="bot-steps text-body-2 mt-3 mb-0">
            <li>{{ t('bot.oa.step1') }}</li>
            <li>{{ t('bot.oa.step2') }}</li>
            <li>{{ t('bot.oa.step3') }}</li>
            <li>{{ t('bot.oa.step4') }}</li>
          </ol>
        </div>
      </v-card>

      <v-card v-if="view.canManage && tg && form.telegramBot" class="mb-4" data-testid="bot-telegram">
        <div class="card-head"><h2>{{ t('bot.telegram.title') }}</h2></div>
        <div class="card-body">
          <p class="text-body-2 text-medium-emphasis mt-0">{{ t('bot.telegram.about') }}</p>
          <div class="d-flex flex-wrap align-center ga-2 mb-3" data-testid="bot-telegram-status">
            <v-chip size="small" variant="tonal" :color="tg.tokenSet ? 'success' : undefined" :prepend-icon="tg.tokenSet ? 'mdi-lock-check-outline' : 'mdi-lock-open-outline'">{{ tg.tokenSet ? t('bot.telegram.tokenSet') : t('bot.telegram.tokenNotSet') }}</v-chip>
            <v-chip v-if="tg.checkResult" size="small" variant="tonal" :color="tg.checkResult === 'ok' ? 'success' : 'error'" data-testid="bot-telegram-check">
              {{ t(`bot.telegram.check.${tgCheckKey(tg.checkResult)}`, { name: tg.name ?? '', username: tg.username ?? '', code: tg.checkResult }) }}
            </v-chip>
            <v-btn v-if="tg.username" :href="`https://t.me/${tg.username}`" target="_blank" rel="noopener" variant="text" size="small" append-icon="mdi-open-in-new" data-testid="bot-telegram-link">{{ t('bot.telegram.open') }}</v-btn>
          </div>
          <v-alert v-if="tg?.unreadable" type="warning" variant="tonal" density="compact" class="mb-3">{{ t('bot.telegram.unreadable') }}</v-alert>
          <v-alert v-if="!view.canSetCredentials" type="info" variant="tonal" density="compact" class="mb-3" data-testid="bot-telegram-admin-only">{{ t('bot.telegram.adminOnly') }}</v-alert>
          <template v-else>
            <v-text-field v-model="tgToken" type="password" autocomplete="off" :label="t('bot.telegram.token')" :placeholder="tg?.tokenSet ? t('bot.telegram.keep') : ''" variant="outlined" density="comfortable" hide-details data-testid="bot-telegram-token" />
            <p class="text-caption text-medium-emphasis mt-2 mb-3">{{ t('bot.telegram.writeOnly') }}</p>
          </template>
          <div class="d-flex align-center flex-wrap ga-3 mb-4">
            <v-btn v-if="view.canSetCredentials" color="primary" variant="flat" :loading="busy" :disabled="!tgToken.trim()" data-testid="bot-telegram-save" @click="saveTelegram">{{ t('bot.telegram.save') }}</v-btn>
            <v-btn v-if="tg?.tokenSet" variant="outlined" :disabled="busy" data-testid="bot-telegram-recheck" @click="recheckTelegram">{{ t('bot.telegram.recheck') }}</v-btn>
            <v-btn v-if="view.canSetCredentials && tg?.tokenSet" variant="text" color="error" :disabled="busy" data-testid="bot-telegram-clear" @click="clearingTg = true">{{ t('bot.telegram.clear') }}</v-btn>
          </div>
          <ol class="bot-steps text-body-2 mb-0">
            <li>{{ t('bot.telegram.step1') }}</li>
            <li>{{ t('bot.telegram.step2') }}</li>
            <li>{{ t('bot.telegram.step3') }}</li>
            <li>{{ t('bot.telegram.step4') }}</li>
          </ol>
        </div>
      </v-card>
    </template>

    <ConfirmDialog
      :model-value="!!unbinding"
      :title="t('bot.groups.unbindTitle')"
      :text="t('bot.groups.unbindText')"
      :confirm-label="t('bot.groups.unbind')"
      destructive
      @update:model-value="v => !v && (unbinding = null)"
      @confirm="unbind"
    />
    <ConfirmDialog
      v-model="clearingOa"
      :title="t('bot.oa.clearTitle')"
      :text="t('bot.oa.clearText')"
      :confirm-label="t('bot.oa.clear')"
      destructive
      @confirm="clearOa"
    />
    <ConfirmDialog
      v-model="clearingTg"
      :title="t('bot.telegram.clearTitle')"
      :text="t('bot.telegram.clearText')"
      :confirm-label="t('bot.telegram.clear')"
      destructive
      @confirm="clearTelegram"
    />
    <SettingsReauthDialog v-model="reauth" :stash="null" />
  </div>
</template>

<style scoped>
.bot-head { display: flex; align-items: flex-start; gap: 16px; padding: 16px; flex-wrap: wrap; }
.bot-head__text { flex: 1 1 240px; min-width: 0; }
.bot-grid { display: grid; grid-template-columns: minmax(140px, 200px) 1fr; gap: 16px 24px; align-items: start; }
@media (max-width: 700px) { .bot-grid { grid-template-columns: 1fr; gap: 6px; } }
.bot-steps { padding-left: 20px; margin: 0 0 12px; }
.bot-steps li { margin-bottom: 4px; }
.bot-code { font-family: 'IBM Plex Mono', ui-monospace, monospace; font-size: 1rem; padding: 4px 8px; border-radius: 6px; background: rgba(var(--v-theme-primary), .08); letter-spacing: .04em; }
.bot-oa-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media (max-width: 700px) { .bot-oa-fields { grid-template-columns: 1fr; } }
</style>
