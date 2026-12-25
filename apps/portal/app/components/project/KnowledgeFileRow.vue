<script setup lang="ts">
import type { Attachment } from '@yoda/shared'
import { canKeep, canSkip, fileReasonKey } from '~/utils/knowledgeFiles'

/** One project file on the Knowledge tab: where its screening stands and why, and what a person may do with it. */
const props = defineProps<{ file: Attachment; canDecide: boolean; busy?: boolean }>()
const emit = defineEmits<{ decide: [what: 'keep' | 'skip']; noAi: [value: boolean]; download: [] }>()
const { t } = useI18n()
const { date } = useDateFormat()
const why = computed(() => {
  const k = props.file.knowledge
  if (!k) return ''
  const key = fileReasonKey(k)
  return k.note || (key ? t(key) : '')
})
</script>

<template>
  <li class="kf-row" :data-state="file.knowledge?.state" data-testid="attachment-row">
    <v-icon icon="mdi-file-document-outline" size="20" class="text-medium-emphasis" aria-hidden="true" />
    <div class="kf-row__main">
      <div class="kf-row__name">
        <span class="font-weight-medium">{{ file.fileName }}</span>
        <StatusChip v-if="file.knowledge" kind="knowledgeFile" :value="file.knowledge.state" size="x-small" data-testid="file-state" />
      </div>
      <div class="text-caption text-medium-emphasis">
        {{ (file.sizeBytes / 1024).toFixed(1) }} KB · {{ file.uploadedByName }} · {{ date(file.createdAt) }}
      </div>
      <div v-if="why" class="text-caption" data-testid="file-why">{{ why }}</div>
    </div>
    <div class="kf-row__actions">
      <v-checkbox :model-value="file.noAi" :label="t('knowledge.noAi')" density="compact" hide-details @update:model-value="(v) => emit('noAi', !!v)" />
      <template v-if="canDecide && file.knowledge">
        <v-btn v-if="canKeep(file)" variant="text" size="small" prepend-icon="mdi-bookmark-plus-outline" :loading="busy" :aria-label="t('knowledge.files.keepOf', { name: file.fileName })" data-testid="file-keep" @click="emit('decide', 'keep')">{{ t(file.knowledge.state === 'summarized' ? 'knowledge.files.keepWhole' : 'knowledge.files.keep') }}</v-btn>
        <v-btn v-if="canSkip(file)" variant="text" size="small" prepend-icon="mdi-bookmark-remove-outline" :loading="busy" :aria-label="t('knowledge.files.skipOf', { name: file.fileName })" data-testid="file-skip" @click="emit('decide', 'skip')">{{ t('knowledge.files.skip') }}</v-btn>
      </template>
      <v-btn variant="text" color="primary" size="small" prepend-icon="mdi-download" data-testid="attachment-download" @click="emit('download')">{{ t('knowledge.download') }}</v-btn>
    </div>
  </li>
</template>

<style scoped>
.kf-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding: 10px 16px; }
.kf-row + .kf-row { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.kf-row__main { flex: 1 1 240px; min-width: 0; overflow-wrap: anywhere; }
.kf-row__name { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; }
.kf-row__actions { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
</style>
