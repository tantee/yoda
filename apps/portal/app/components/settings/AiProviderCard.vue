<script setup lang="ts">
import { AI_PROVIDER_TYPES, PRESET_DISPLAY, providerSpec, REASONING_LEVELS, type ReasoningLevel, type AiProviderEntry, type AiProviderType, type AiProviderView, type AiRole, type SettingsTestResult } from '@yoda/shared'
import { computed, ref, useI18n, useId } from '#imports'
import { baseUrlForType, providerState, reasoningType, showBaseUrl } from '~/utils/aiProviders'
import type { SecretDraft } from '~/utils/settings'
import EnvLockChip from './EnvLockChip.vue'
import ProviderMark from './ProviderMark.vue'
import TestResult from './TestResult.vue'

/**
 * One AI provider in the list (System settings > AI, 1.8.0): a summary row (mark, name, type, address, state, the
 * roles using it, on/off, test, edit, remove) and, opened, its editor: name, type, base URL, the write-only key and
 * the type's links. A field set in env is locked with its variable. Removing is refused while a role uses it.
 */
type TestOutcome = { result?: SettingsTestResult; error?: string; draft: boolean }
const props = defineProps<{
  entry: AiProviderEntry
  /** The saved provider (absent for a new one). */
  view?: AiProviderView
  keyDraft?: SecretDraft
  roles: AiRole[]
  open: boolean
  /** The form may change providers (not env-locked, master key usable for keys). */
  editable: boolean
  keyBlocked: boolean
  testing: boolean
  testDisabled: boolean
  outcome?: TestOutcome
  canTest: boolean
  nameError?: string | null
}>()
const emit = defineEmits<{
  'update:open': [open: boolean]
  change: [patch: Partial<Omit<AiProviderEntry, 'id'>>]
  'name-done': []
  key: [draft: SecretDraft]
  remove: []
  test: []
}>()
const { t } = useI18n()
const uid = useId()

const spec = computed(() => providerSpec(props.entry.type))
const state = computed(() => providerState(props.entry, props.view, props.keyDraft))
const locks = computed(() => props.view?.locks ?? {})
const removable = computed(() => props.editable && !props.roles.length && !Object.keys(locks.value).length)
const typeName = (type: AiProviderType) => t(`settings.aiProviders.preset.${type}`)
const typeItems = computed(() =>
  AI_PROVIDER_TYPES.filter(ty => !props.entry.id.match(/^(openai|custom)$/) || ty !== 'anthropic')
    .filter(ty => props.entry.id !== 'anthropic' || ty === 'anthropic')
    .map(ty => ({ value: ty, title: typeName(ty), selfHosted: providerSpec(ty).selfHosted })),
)
const status = computed<'ready' | 'off' | 'notReady'>(() => (!props.entry.enabled ? 'off' : state.value.ready ? 'ready' : 'notReady'))
const keyState = computed(() => {
  if (props.keyDraft?.mode === 'clear') return 'clear'
  if (props.keyDraft?.mode === 'replace') return 'typing'
  if (state.value.endpointMoved) return 'moved'
  if (props.view?.key.unavailable) return 'unavailable'
  return props.view?.key.set ? 'set' : 'unset'
})
const keyEditable = computed(() => props.editable && !props.keyBlocked && !locks.value.key)
const editingKey = computed(() => keyEditable.value && (keyState.value === 'typing' || keyState.value === 'unset' || keyState.value === 'moved'))
const confirmRemove = ref(false)

function pickType(type: AiProviderType | null) {
  if (!type || type === props.entry.type) return
  emit('change', { type, baseUrl: baseUrlForType(type, props.entry.baseUrl) })
}
const how = (env: string) => t('settings.lock.how.env', { name: env })
</script>

<template>
  <section
    class="ai-provider"
    :class="{ 'ai-provider--open': open, 'ai-provider--off': !entry.enabled }"
    :data-provider="entry.id"
    :data-type="entry.type"
    :data-ready="state.ready"
    :data-testid="`ai-provider-${entry.id}`"
  >
    <header class="ai-provider__row">
      <ProviderMark :preset="entry.type" />
      <button type="button" class="ai-provider__title" :aria-expanded="open" :aria-controls="`${uid}-body`" :data-testid="`ai-provider-toggle-${entry.id}`" @click="emit('update:open', !open)">
        <span class="ai-provider__name">
          <span class="text-body-1 font-weight-medium">{{ entry.name || typeName(entry.type) }}</span>
          <span class="ai-tag">{{ PRESET_DISPLAY[entry.type] }}</span>
          <span v-if="state.selfHosted" class="ai-tag ai-tag--local"><v-icon icon="mdi-shield-home-outline" size="12" aria-hidden="true" />{{ t('settings.aiProviders.selfHostedShort') }}</span>
          <span v-if="state.isNew" class="ai-tag ai-tag--new">{{ t('settings.aiProviders.new') }}</span>
        </span>
        <span class="ai-provider__url text-caption">{{ state.url ?? t('settings.aiProviders.noUrl') }}</span>
        <span class="ai-provider__roles text-caption">
          <template v-if="roles.length">{{ t('settings.aiProviders.inUse', { roles: roles.map(r => t(`settings.aiProviders.role.${r}`)).join(', ') }) }}</template>
          <template v-else>{{ t('settings.aiProviders.unused') }}</template>
        </span>
      </button>
      <span class="ai-chip" :class="`ai-chip--${status}`" :data-testid="`ai-provider-state-${entry.id}`">
        <v-icon :icon="status === 'ready' ? 'mdi-check-circle-outline' : status === 'off' ? 'mdi-pause-circle-outline' : 'mdi-circle-outline'" size="14" aria-hidden="true" />
        {{ t(`settings.aiProviders.status.${status}`) }}
      </span>
      <div class="ai-provider__actions">
        <v-switch
          :model-value="entry.enabled"
          :disabled="!editable"
          color="primary"
          density="compact"
          hide-details
          inset
          :aria-label="t('settings.aiProviders.enabled')"
          :data-testid="`ai-provider-enabled-${entry.id}`"
          @update:model-value="(v: boolean | null) => emit('change', { enabled: !!v })"
        />
        <v-btn
          v-if="canTest"
          variant="tonal"
          color="primary"
          size="small"
          prepend-icon="mdi-connection"
          :loading="testing"
          :disabled="testDisabled"
          :data-testid="`ai-test-${entry.id}`"
          @click="emit('test')"
        >{{ t('settings.aiProviders.testShort') }}</v-btn>
        <v-btn
          :icon="open ? 'mdi-chevron-up' : 'mdi-pencil-outline'"
          size="small"
          variant="text"
          :aria-label="open ? t('settings.aiProviders.close') : t('settings.aiProviders.edit')"
          :title="open ? t('settings.aiProviders.close') : t('settings.aiProviders.edit')"
          :data-testid="`ai-provider-edit-${entry.id}`"
          @click="emit('update:open', !open)"
        />
        <v-btn
          icon="mdi-delete-outline"
          size="small"
          variant="text"
          color="error"
          :disabled="!removable"
          :aria-label="t('settings.aiProviders.remove')"
          :title="roles.length ? t('settings.aiProviders.removeInUse') : Object.keys(locks).length ? t('settings.aiProviders.removeLocked') : t('settings.aiProviders.remove')"
          :data-testid="`ai-provider-remove-${entry.id}`"
          @click="view ? (confirmRemove = true) : emit('remove')"
        />
      </div>
    </header>
    <p v-if="roles.length && !entry.enabled" class="ai-provider__warn text-caption text-warning mb-0" data-testid="ai-provider-off-in-use">
      <v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" /> {{ t('settings.aiProviders.offInUse') }}
    </p>
    <div v-if="confirmRemove" class="ai-provider__confirm" role="alert" :data-testid="`ai-provider-confirm-${entry.id}`">
      <v-icon icon="mdi-alert-outline" color="error" size="18" aria-hidden="true" />
      <span class="text-body-2">{{ t('settings.aiProviders.removeConfirm', { name: entry.name }) }}</span>
      <v-spacer />
      <v-btn size="small" variant="text" @click="confirmRemove = false">{{ t('common.cancel') }}</v-btn>
      <v-btn size="small" variant="flat" color="error" :data-testid="`ai-provider-remove-yes-${entry.id}`" @click="confirmRemove = false; emit('remove')">{{ t('settings.aiProviders.remove') }}</v-btn>
    </div>

    <div v-if="open" :id="`${uid}-body`" class="ai-provider__body">
      <div class="setting-field">
        <label :for="`${uid}-name`" class="setting-label">{{ t('settings.aiProviders.name') }}</label>
        <v-text-field
          :id="`${uid}-name`"
          :model-value="entry.name"
          :disabled="!editable"
          :error-messages="nameError ? [nameError] : []"
          :placeholder="typeName(entry.type)"
          maxlength="60"
          hide-details="auto"
          :data-testid="`ai-provider-name-${entry.id}`"
          @update:model-value="(v: string) => emit('change', { name: v ?? '' })"
          @blur="emit('name-done')"
        />
        <p class="setting-meta mb-0">{{ t('settings.aiProviders.idNote', { id: entry.id }) }}</p>
      </div>
      <div class="setting-field">
        <label :for="`${uid}-type`" class="setting-label">{{ t('settings.aiProviders.presetLabel') }}</label>
        <div class="d-flex align-center ga-2">
          <v-select
            :id="`${uid}-type`"
            :model-value="entry.type"
            :items="typeItems"
            :disabled="!editable || !!locks.type"
            hide-details
            :data-testid="`ai-provider-type-${entry.id}`"
            @update:model-value="pickType"
          >
            <template #item="{ props: itemProps, item }">
              <v-list-item v-bind="itemProps" :data-preset="item.value">
                <template #prepend><ProviderMark :preset="item.value" small class="mr-3" /></template>
                <template v-if="item.raw.selfHosted" #append>
                  <span class="ai-tag ai-tag--local"><v-icon icon="mdi-shield-home-outline" size="12" aria-hidden="true" />{{ t('settings.aiProviders.selfHostedShort') }}</span>
                </template>
              </v-list-item>
            </template>
          </v-select>
          <EnvLockChip v-if="locks.type" reason="env" :env-name="locks.type" :how-key="'settings.lock.how.env'" />
        </div>
        <p class="setting-meta mb-0">{{ t(`settings.aiProviders.presetHint.${entry.type}`) }}</p>
      </div>
      <div v-if="showBaseUrl(entry.type, entry.baseUrl) || locks.baseUrl" class="setting-field">
        <label :for="`${uid}-url`" class="setting-label">{{ t('settings.aiProviders.baseUrl') }}</label>
        <div class="d-flex align-center ga-2">
          <v-text-field
            :id="`${uid}-url`"
            :model-value="entry.baseUrl ?? ''"
            :disabled="!editable || !!locks.baseUrl"
            :placeholder="spec.urlExample"
            class="setting-mono"
            hide-details="auto"
            spellcheck="false"
            :data-testid="`ai-provider-url-${entry.id}`"
            @update:model-value="(v: string) => emit('change', { baseUrl: (v ?? '').trim() || null })"
          />
          <EnvLockChip v-if="locks.baseUrl" reason="env" :env-name="locks.baseUrl" :how-key="'settings.lock.how.env'" />
        </div>
        <p class="setting-meta mb-0">{{ t('settings.aiProviders.baseUrlHelp', { example: spec.urlExample }) }}</p>
      </div>

      <div class="setting-field">
        <label :for="`${uid}-reasoning`" class="setting-label">{{ t('settings.aiProviders.reasoning') }}</label>
        <v-select
          :id="`${uid}-reasoning`"
          :model-value="entry.reasoning ?? 'high'"
          :items="REASONING_LEVELS.map(v => ({ value: v, title: t(`chatAgent.reasoning.${v}`) }))"
          :disabled="!editable || !reasoningType(entry.type)"
          hide-details="auto"
          class="ai-provider__reasoning"
          :data-testid="`ai-provider-reasoning-${entry.id}`"
          @update:model-value="(v: ReasoningLevel) => emit('change', { reasoning: v })"
        />
        <p class="setting-meta mb-0">{{ t(reasoningType(entry.type) ? 'settings.aiProviders.reasoningHelp' : 'settings.aiProviders.reasoningNone') }}</p>
      </div>

      <div class="setting-field">
        <span class="setting-label">{{ t('settings.aiProviders.apiKey') }}<template v-if="state.keyNeed === 'optional'"> · {{ t('settings.aiProviders.keyOptional') }}</template></span>
        <p v-if="state.keyNeed === 'none' && keyState === 'unset'" class="setting-meta mb-0" :data-testid="`ai-nokey-${entry.id}`">
          <v-icon icon="mdi-key-remove" size="14" aria-hidden="true" /> {{ t('settings.aiProviders.keyNone') }}
        </p>
        <div v-else-if="editingKey" class="d-flex align-start ga-2">
          <v-text-field
            :model-value="keyDraft?.mode === 'replace' ? keyDraft.value : ''"
            type="password"
            autocomplete="new-password"
            spellcheck="false"
            :placeholder="t('settings.secret.placeholder')"
            :aria-label="t('settings.aiProviders.apiKey')"
            hide-details="auto"
            :data-testid="`ai-provider-key-${entry.id}`"
            @update:model-value="(v: string) => emit('key', { mode: 'replace', value: v ?? '' })"
          />
          <v-btn v-if="view?.key.set && !state.endpointMoved" variant="text" class="mt-2" @click="emit('key', { mode: 'keep', value: '' })">{{ t('common.cancel') }}</v-btn>
        </div>
        <div v-else class="secret-box" :class="{ 'secret-box--locked': !keyEditable }">
          <template v-if="keyState === 'clear'">
            <v-icon icon="mdi-delete-outline" color="error" size="18" aria-hidden="true" />
            <span class="text-error text-body-2">{{ t('settings.secret.willClear') }}</span>
            <v-spacer />
            <v-btn size="small" variant="text" @click="emit('key', { mode: 'keep', value: '' })">{{ t('settings.secret.undo') }}</v-btn>
          </template>
          <template v-else>
            <template v-if="keyState === 'unavailable'">
              <v-icon icon="mdi-alert-outline" color="warning" size="18" aria-hidden="true" />
              <span class="text-body-2">{{ t('settings.secret.unavailable') }}</span>
            </template>
            <template v-else-if="keyState === 'set'">
              <v-icon icon="mdi-check-circle" color="success" size="18" aria-hidden="true" />
              <span class="text-body-2 text-success font-weight-medium" :data-testid="`ai-provider-key-set-${entry.id}`">{{ t('settings.secret.set') }}</span>
              <span class="secret-hint" aria-hidden="true">{{ view?.key.hint ? `···${view.key.hint}` : '····' }}</span>
            </template>
            <span v-else class="text-body-2 text-medium-emphasis">{{ t('settings.secret.unset') }}</span>
            <v-spacer />
            <template v-if="keyEditable">
              <v-btn size="small" variant="text" color="primary" :data-testid="`ai-provider-key-replace-${entry.id}`" @click="emit('key', { mode: 'replace', value: '' })">{{ t('settings.secret.replace') }}</v-btn>
              <v-btn v-if="view?.key.set" size="small" variant="text" color="error" @click="emit('key', { mode: 'clear', value: '' })">{{ t('settings.secret.clear') }}</v-btn>
            </template>
            <EnvLockChip v-else-if="locks.key" reason="env" :env-name="locks.key" :how-key="'settings.lock.how.env'" />
            <v-icon v-else icon="mdi-lock-outline" size="18" class="text-medium-emphasis" aria-hidden="true" />
          </template>
        </div>
        <p v-if="state.endpointMoved && view?.key.set && !locks.key" class="setting-meta text-warning mb-0" :data-testid="`ai-provider-key-moved-${entry.id}`">{{ t('settings.aiProviders.keyMoved') }}</p>
        <p v-else-if="keyBlocked && editable" class="setting-meta text-warning mb-0">{{ t('settings.secret.keyBlocked') }}</p>
        <p v-else class="setting-meta mb-0">{{ t('settings.secret.writeOnly') }}</p>
        <p v-if="locks.key" class="setting-meta mb-0">{{ how(locks.key) }}</p>
      </div>

      <div class="ai-privacy" :class="state.selfHosted ? 'ai-privacy--local' : 'ai-privacy--cloud'" :data-testid="`ai-privacy-${entry.id}`">
        <v-icon :icon="state.selfHosted ? 'mdi-shield-home-outline' : 'mdi-cloud-arrow-up-outline'" size="18" aria-hidden="true" />
        <span>
          {{ state.selfHosted ? t('settings.aiProviders.selfHosted') : t('settings.aiProviders.cloud') }}
          <span class="d-block text-caption">{{ state.selfHosted ? t('settings.aiProviders.free') : t('settings.aiProviders.billed') }}</span>
        </span>
      </div>
      <p v-if="spec.api === 'anthropic'" class="setting-meta mb-0" data-testid="ai-anthropic-no-embed">
        <v-icon icon="mdi-information-outline" size="14" aria-hidden="true" /> {{ t('settings.aiProviders.noEmbeddings') }}
      </p>
      <div class="ai-provider__links text-caption">
        <a v-if="spec.keyUrl" :href="spec.keyUrl" target="_blank" rel="noopener noreferrer" class="text-primary">{{ t('settings.aiProviders.getKey') }} <v-icon icon="mdi-open-in-new" size="12" aria-hidden="true" /></a>
        <a :href="spec.docsUrl" target="_blank" rel="noopener noreferrer" class="text-primary">{{ t('settings.aiProviders.docs') }} <v-icon icon="mdi-open-in-new" size="12" aria-hidden="true" /></a>
        <span v-if="canTest" class="text-medium-emphasis">{{ t('settings.aiProviders.testHint') }}</span>
      </div>
    </div>
    <div v-if="outcome?.result || outcome?.error" class="ai-provider__result">
      <TestResult v-if="outcome.result" :result="outcome.result" :draft="outcome.draft" :data-testid="`ai-test-result-${entry.id}`" />
      <v-alert v-if="outcome.error" type="error" variant="tonal" density="compact">{{ outcome.error }}</v-alert>
    </div>
  </section>
</template>

<style scoped>
.ai-provider { border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); background: rgb(var(--v-theme-surface)); }
.ai-provider:last-child { border-bottom: 0; }
.ai-provider--open { background: rgba(var(--v-theme-primary), .025); }
.ai-provider--off .ai-provider__title, .ai-provider--off :deep(.provider-mark) { opacity: .6; }
.ai-provider__row { display: flex; align-items: center; gap: 12px; padding: 12px 16px; flex-wrap: wrap; }
.ai-provider__title { flex: 1 1 160px; min-width: 0; display: grid; gap: 2px; text-align: left; background: none; border: 0; padding: 0; color: inherit; cursor: pointer; }
.ai-provider__title:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 2px; border-radius: 4px; }
.ai-provider__name { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.ai-provider__url { font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-provider__roles { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ai-provider__actions { display: flex; align-items: center; gap: 4px; }
.ai-provider__warn, .ai-provider__confirm { padding: 0 16px 10px 64px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ai-provider__body { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); gap: 16px 24px; padding: 4px 16px 16px 64px; }
.ai-provider__links { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; grid-column: 1 / -1; }
.ai-provider__links a { text-decoration: none; }
.ai-provider__result { padding: 0 16px 14px 64px; }
.ai-tag { display: inline-flex; align-items: center; gap: 3px; padding: 1px 8px; border-radius: 999px; font-size: .6875rem; background: rgba(var(--v-theme-on-surface), .06); color: rgba(var(--v-theme-on-surface), .75); white-space: nowrap; }
.ai-tag--local { background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); }
.ai-tag--new { background: rgba(var(--v-theme-info), .14); color: rgb(var(--v-theme-info)); }
.ai-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; font-size: .75rem; white-space: nowrap; }
.ai-chip--ready { background: rgba(var(--v-theme-success), .12); color: rgb(var(--v-theme-success)); }
.ai-chip--notReady { background: rgba(var(--v-theme-warning), .14); color: rgb(var(--v-theme-warning)); }
.ai-chip--off { background: rgba(var(--v-theme-on-surface), .06); color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ai-privacy { display: flex; align-items: flex-start; gap: 8px; padding: 8px 12px; border-radius: 6px; font-size: .8125rem; align-self: start; }
.ai-privacy--local { background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); }
.ai-privacy--cloud { background: rgba(var(--v-theme-on-surface), .04); color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.secret-box { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; min-height: 40px; padding: 4px 8px 4px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 4px; }
.secret-box--locked { background: rgb(var(--v-theme-neutral-soft)); }
.secret-hint { font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .875rem; letter-spacing: .1em; }
@media (max-width: 599px) {
  .ai-provider__body, .ai-provider__warn, .ai-provider__confirm, .ai-provider__result { padding-left: 16px; }
}
</style>
