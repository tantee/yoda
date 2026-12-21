<script setup lang="ts">
import type { InboxRequest } from '@yoda/shared'
import { errorParams } from '~/utils/errors'
import { requestLabel } from '~/utils/inbox'

/**
 * Merging requests (request triage phase C, §9.1): pick the primary (the oldest first, so the first requester keeps the
 * first number), let the AI draft one title and summary that keeps what each request adds, edit it, and see everyone
 * who will be told. Undo stays possible ("แยกออก") until the primary becomes work.
 */
const props = defineProps<{ modelValue: boolean; requests: InboxRequest[] }>()
const emit = defineEmits<{ 'update:modelValue': [v: boolean]; merged: [primaryId: string] }>()
const { t } = useI18n()
const api = useApi()

const sorted = computed(() => [...props.requests].sort((a, b) => a.number - b.number))
const primaryId = ref<string | null>(null)
const title = ref('')
const summary = ref('')
const busy = ref(false)
const drafting = ref(false)
const error = ref('')
const draftNote = ref('')
const primary = computed(() => sorted.value.find(r => r.id === primaryId.value) ?? null)
const others = computed(() => sorted.value.filter(r => r.id !== primaryId.value))

watch(() => props.modelValue, (open) => {
  if (!open) return
  primaryId.value = sorted.value[0]?.id ?? null
  error.value = ''
  draftNote.value = ''
}, { immediate: true })
watch(primary, (p) => {
  title.value = p?.title ?? ''
  summary.value = p?.summary ?? ''
}, { immediate: true })

/** Everyone the merged request is for: the requesters of all of them, once each. */
const told = computed(() => {
  const seen = new Map<string, string>()
  for (const r of sorted.value) for (const p of r.requesters) if (!seen.has(p.id)) seen.set(p.id, p.name)
  return [...seen.values()]
})

async function draft() {
  if (!primary.value) return
  drafting.value = true
  draftNote.value = ''
  try {
    const res = await api<{ title: string; summary: string }>('/requests/merge/draft', { method: 'POST', body: { primaryId: primary.value.id, otherIds: others.value.map(r => r.id) } })
    title.value = res.title
    summary.value = res.summary
    draftNote.value = t('triage.c.draftReady')
  } catch (e) {
    draftNote.value = t(errorKey(e), errorParams(e, t))
  } finally {
    drafting.value = false
  }
}

async function submit() {
  if (!primary.value || !title.value.trim()) return
  busy.value = true
  error.value = ''
  try {
    await api('/requests/merge', { method: 'POST', body: { primaryId: primary.value.id, otherIds: others.value.map(r => r.id), title: title.value.trim(), summary: summary.value } })
    emit('merged', primary.value.id)
    emit('update:modelValue', false)
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog :model-value="modelValue" :title="t('triage.c.mergeTitle', { n: requests.length })" :busy="busy" scrollable size="editor" data-testid="merge-dialog" @update:model-value="v => emit('update:modelValue', v)">
    <div class="merge-form">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" data-testid="merge-error">{{ error }}</v-alert>
      <div>
        <div class="text-body-2 font-weight-medium mb-1">{{ t('triage.c.primary') }}</div>
        <p class="text-caption text-medium-emphasis mb-2">{{ t('triage.c.primaryHelp') }}</p>
        <v-radio-group v-model="primaryId" hide-details density="compact" data-testid="merge-primary">
          <v-radio v-for="r in sorted" :key="r.id" :value="r.id" color="primary" :data-testid="`merge-primary-${r.number}`">
            <template #label>
              <span class="text-body-2"><span class="tabular-nums font-weight-medium">{{ requestLabel(r.number) }}</span> {{ r.title }} <span class="text-caption text-medium-emphasis">· {{ r.requesters.map(p => p.name).join(', ') || '–' }}</span></span>
            </template>
          </v-radio>
        </v-radio-group>
      </div>
      <div class="d-flex align-center ga-2">
        <v-btn variant="tonal" size="small" prepend-icon="mdi-creation-outline" :loading="drafting" data-testid="merge-draft" @click="draft">{{ t('triage.c.mergeDraft') }}</v-btn>
        <span v-if="draftNote" class="text-caption text-medium-emphasis" data-testid="merge-draft-note">{{ draftNote }}</span>
      </div>
      <v-text-field v-model="title" :label="t('workItems.titleRequired')" maxlength="200" hide-details="auto" data-testid="merge-title" />
      <v-textarea v-model="summary" :label="t('triage.c.mergedSummary')" rows="5" auto-grow hide-details="auto" data-testid="merge-summary" />
      <div class="merge-told" data-testid="merge-told">
        <div class="text-body-2 font-weight-medium"><v-icon icon="mdi-bell-outline" size="16" aria-hidden="true" /> {{ t('triage.c.toldTitle', { n: told.length }) }}</div>
        <div class="text-body-2">{{ told.join(', ') || '–' }}</div>
        <div class="text-caption text-medium-emphasis">{{ t('triage.c.toldHelp') }}</div>
      </div>
    </div>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!primary || !title.trim()" data-testid="merge-submit" @click="submit">{{ t('triage.c.mergeSubmit') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.merge-form { display: flex; flex-direction: column; gap: 12px; }
.merge-told { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px 12px; display: flex; flex-direction: column; gap: 2px; background: rgb(var(--v-theme-background)); }
.merge-form :deep(.v-radio .v-label) { opacity: 1; white-space: normal; }
</style>
