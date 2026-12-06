<script setup lang="ts">
import type { AiModelInfo, AiModelList } from '@yoda/shared'
import { computed, ref, useI18n, useId, watch } from '#imports'
import { formatDateTime } from '~/utils/dates'
import { isReasoningHeavyModel } from '@yoda/shared'
import { formatContext, modelListed, searchModels } from '~/utils/aiProviders'
import AppDialog from '../AppDialog.vue'

/**
 * A role's model (System settings > AI): a free-text model id (any id the provider serves, aliases such as
 * OpenRouter's `~anthropic/claude-sonnet-latest` included) and a browser over the provider's whole model list:
 * substring search across every id and display name, a virtual list (500+ models stay fast), the context length,
 * when core fetched the list and a refresh. Under the field it says whether the id is in the list.
 */
const props = defineProps<{
  modelValue: string
  /** Shown as the browser's title. */
  providerName: string
  /** The provider's list (core's cache), null before it was loaded. */
  list: AiModelList | null
  loading?: boolean
  /** The list can be loaded: the provider is saved (a draft server's list is not fetched, 8.5). */
  canLoad: boolean
  /** The type's suggestions for this role, shown first. */
  suggestions: string[]
  label: string
  disabled?: boolean
  errorMessages?: string[]
  testid?: string
  /** A chat role (draft, fast): warn when the model is one that thinks at length (1.47.1). */
  chatRole?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string]; load: [refresh: boolean] }>()
const { t, locale } = useI18n()
const fieldId = `model-${useId()}`

const open = ref(false)
const query = ref('')
const models = computed<AiModelInfo[]>(() => props.list?.models ?? [])
const byId = computed(() => new Map(models.value.map(m => [m.id, m])))
const results = computed(() => searchModels(models.value, query.value))
const listed = computed(() => modelListed(models.value, props.modelValue))
const current = computed(() => byId.value.get(props.modelValue.trim()) ?? null)
const fetchedAt = computed(() => (props.list?.fetchedAt ? formatDateTime(props.list.fetchedAt, locale.value) : ''))
const reasoningHeavy = computed(() => !!props.chatRole && isReasoningHeavyModel(props.modelValue))
const queryIsNew = computed(() => !!query.value.trim() && !byId.value.has(query.value.trim()))

function browse() {
  query.value = ''
  open.value = true
  if (!props.list && props.canLoad) emit('load', false)
}
function pick(id: string) {
  emit('update:modelValue', id)
  open.value = false
}
watch(() => props.canLoad, (can) => {
  if (!can) open.value = false
})
</script>

<template>
  <div class="model-picker" :data-testid="testid">
    <v-text-field
      :id="fieldId"
      :model-value="modelValue"
      :label="label"
      :disabled="disabled"
      :error-messages="errorMessages"
      class="setting-mono"
      density="comfortable"
      hide-details="auto"
      spellcheck="false"
      autocomplete="off"
      :data-testid="testid ? `${testid}-input` : undefined"
      @update:model-value="(v: string) => emit('update:modelValue', v ?? '')"
    >
      <template #append-inner>
        <v-btn
          icon="mdi-text-box-search-outline"
          size="small"
          variant="text"
          density="comfortable"
          :disabled="disabled"
          :aria-label="t('settings.aiProviders.browse')"
          :title="t('settings.aiProviders.browse')"
          :data-testid="testid ? `${testid}-browse` : undefined"
          @click="browse"
        />
      </template>
    </v-text-field>
    <p v-if="!disabled && modelValue.trim()" class="model-picker__hint text-caption mb-0" :data-listed="listed" :data-testid="testid ? `${testid}-hint` : undefined">
      <template v-if="listed === true">
        <v-icon icon="mdi-check-circle-outline" size="14" color="success" aria-hidden="true" />
        {{ t('settings.aiProviders.modelListed') }}<template v-if="current?.name"> · {{ current.name }}</template><template v-if="current?.contextLength"> · {{ t('settings.aiProviders.context', { n: formatContext(current.contextLength) }) }}</template>
      </template>
      <template v-else-if="listed === false">
        <v-icon icon="mdi-alert-outline" size="14" color="warning" aria-hidden="true" />
        {{ t('settings.aiProviders.modelNotListed') }}
      </template>
      <template v-else>{{ t('settings.aiProviders.modelHint') }}</template>
    </p>
    <p v-if="!disabled && reasoningHeavy" class="model-picker__hint text-caption mb-0" :data-testid="testid ? `${testid}-reasoning` : undefined">
      <v-icon icon="mdi-head-cog-outline" size="14" color="warning" aria-hidden="true" />
      {{ t('settings.aiProviders.reasoningHeavy') }}
    </p>

    <AppDialog v-model="open" :title="t('settings.aiProviders.browseTitle', { name: providerName })" size="editor" :data-testid="testid ? `${testid}-dialog` : undefined">
      <div class="model-browser">
        <v-text-field
          v-model="query"
          :placeholder="t('settings.aiProviders.searchModels')"
          prepend-inner-icon="mdi-magnify"
          density="comfortable"
          hide-details
          clearable
          autofocus
          spellcheck="false"
          autocomplete="off"
          class="setting-mono"
          :data-testid="testid ? `${testid}-search` : undefined"
          @keydown.enter.prevent="results[0] ? pick(results[0].id) : queryIsNew ? pick(query.trim()) : undefined"
        />
        <div class="model-browser__meta text-caption text-medium-emphasis">
          <span v-if="list && models.length" :data-testid="testid ? `${testid}-count` : undefined">
            {{ query.trim() ? t('settings.aiProviders.modelsFound', { n: results.length, total: models.length }) : t('settings.aiProviders.modelsTotal', { n: models.length }) }}
          </span>
          <span v-if="fetchedAt">· {{ t('settings.aiProviders.fetchedAt', { at: fetchedAt }) }}</span>
          <span v-if="list?.truncated">· {{ t('settings.aiProviders.truncated') }}</span>
          <v-spacer />
          <v-btn
            v-if="canLoad"
            size="small"
            variant="text"
            color="primary"
            prepend-icon="mdi-refresh"
            :loading="loading"
            :data-testid="testid ? `${testid}-refresh` : undefined"
            @click="emit('load', true)"
          >{{ t('settings.aiProviders.refreshModels') }}</v-btn>
        </div>
        <v-alert v-if="list?.code" type="warning" variant="tonal" density="compact" :data-testid="testid ? `${testid}-error` : undefined">
          {{ t('settings.aiProviders.listFailed') }} ({{ list.code }})
        </v-alert>
        <p v-if="!canLoad" class="setting-meta mb-0">{{ t('settings.aiProviders.saveToList') }}</p>

        <div v-if="suggestions.length && !query.trim()" class="model-browser__suggest">
          <span class="text-caption text-medium-emphasis">{{ t('settings.aiProviders.suggested') }}</span>
          <v-chip v-for="s in suggestions" :key="s" size="small" variant="outlined" class="setting-mono" @click="pick(s)">{{ s }}</v-chip>
        </div>

        <div v-if="loading && !models.length" class="model-browser__empty"><v-progress-circular indeterminate size="24" color="primary" /></div>
        <v-virtual-scroll
          v-else-if="results.length"
          :items="results"
          :height="380"
          item-height="52"
          class="model-browser__list"
          role="listbox"
          :data-testid="testid ? `${testid}-list` : undefined"
        >
          <template #default="{ item }">
            <button
              type="button"
              class="model-row"
              :class="{ 'model-row--current': item.id === modelValue.trim() }"
              role="option"
              :aria-selected="item.id === modelValue.trim()"
              :data-model="item.id"
              @click="pick(item.id)"
            >
              <span class="model-row__id">{{ item.id }}</span>
              <span class="model-row__meta">
                <span v-if="item.name" class="model-row__name">{{ item.name }}</span>
                <span v-if="item.contextLength" class="model-row__ctx">{{ t('settings.aiProviders.context', { n: formatContext(item.contextLength) }) }}</span>
              </span>
            </button>
          </template>
        </v-virtual-scroll>
        <p v-else-if="list && models.length" class="model-browser__empty text-body-2 text-medium-emphasis">{{ t('settings.aiProviders.noMatch') }}</p>
        <p v-else-if="list && !list.code" class="model-browser__empty text-body-2 text-medium-emphasis">{{ t('settings.aiProviders.noList') }}</p>

        <div v-if="queryIsNew" class="model-browser__custom">
          <v-btn variant="tonal" color="primary" prepend-icon="mdi-keyboard-outline" :data-testid="testid ? `${testid}-use-typed` : undefined" @click="pick(query.trim())">
            {{ t('settings.aiProviders.useTyped', { id: query.trim() }) }}
          </v-btn>
          <span class="text-caption text-medium-emphasis">{{ t('settings.aiProviders.useTypedHint') }}</span>
        </div>
      </div>
      <template #actions>
        <v-btn variant="outlined" @click="open = false">{{ t('common.cancel') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>

<style scoped>
.model-picker { min-width: 0; }
.model-picker__hint { display: block; margin-top: 4px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); overflow-wrap: anywhere; }
.model-picker__hint .v-icon { vertical-align: -2px; margin-right: 2px; }
.model-browser { display: grid; gap: 12px; }
.model-browser__meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 6px; min-height: 32px; }
.model-browser__suggest { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.model-browser__list { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; }
.model-browser__empty { display: flex; justify-content: center; padding: 24px 0; margin: 0; }
.model-browser__custom { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding-top: 12px; border-top: 1px dashed rgba(var(--v-border-color), var(--v-border-opacity)); }
.model-row {
  display: flex; flex-direction: column; justify-content: center; width: 100%; height: 52px; padding: 0 14px; text-align: left; gap: 2px;
  border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); background: transparent; cursor: pointer; color: inherit;
}
.model-row:hover, .model-row:focus-visible { background: rgba(var(--v-theme-primary), .06); outline: none; }
.model-row--current { background: rgb(var(--v-theme-primary-soft)); }
.model-row__id { font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8125rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.model-row__meta { display: flex; gap: 8px; font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); white-space: nowrap; overflow: hidden; }
.model-row__name { overflow: hidden; text-overflow: ellipsis; }
.model-row__ctx { flex: none; }
</style>
