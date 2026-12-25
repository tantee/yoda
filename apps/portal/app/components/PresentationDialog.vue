<script setup lang="ts">
import type { PresentationCreated, PresentationOptions, PresentationPart, PresentationState, WorkspaceDocScreen } from '@yoda/shared'
import { screenWidth } from '@yoda/shared'
import { computed, onBeforeUnmount, ref, useApi, useI18n, useUpload, watch } from '#imports'
import { documentScreen } from '~/utils/documentScreen'
import { diagramPicture, screenPicture } from '~/utils/presentationPicture'

/**
 * Slides for a meeting (1.121.0, docs/design/presentation-export.md): choose the parts, then the browser draws the
 * pictures and core makes the file. Optional and beside the work: it changes nothing in the workspace or the task.
 */
const props = defineProps<{ modelValue: boolean; /** `/workspaces/<id>` or `/tasks/<id>`. */ path: string; /** The version on screen. */ n?: number }>()
const emit = defineEmits<{ 'update:modelValue': [open: boolean] }>()
const { t } = useI18n()
const api = useApi()
const { downloadPath } = useUpload()

const options = ref<PresentationOptions | null>(null)
const loadFailed = ref(false)
const picked = ref<PresentationPart[]>([])
const shorten = ref(false)
const step = ref<'choose' | 'pictures' | 'file' | 'ready'>('choose')
const drawn = ref({ done: 0, total: 0 })
const made = ref<PresentationState | null>(null)
const error = ref('')
let work: AbortController | null = null

const busy = computed(() => step.value === 'pictures' || step.value === 'file')
const percent = computed(() => (step.value === 'file' ? 90 : drawn.value.total ? Math.round((drawn.value.done / drawn.value.total) * 80) : 0))
const progress = computed(() => {
  if (step.value === 'pictures') return t('presentation.drawing', { done: Math.min(drawn.value.done + 1, drawn.value.total), total: drawn.value.total })
  return t(made.value?.step === 'shorten' ? 'presentation.shortening' : made.value?.state === 'queued' ? 'presentation.queued' : 'presentation.making')
})

async function load() {
  loadFailed.value = false
  options.value = null
  try {
    const o = await api<PresentationOptions>(`${props.path}/presentation`, { query: props.n ? { n: props.n } : {} })
    options.value = o
    picked.value = o.parts.map(p => p.part)
    shorten.value = false
  } catch {
    loadFailed.value = true
  }
}
watch(() => props.modelValue, (open) => {
  if (open) {
    step.value = 'choose'
    error.value = ''
    made.value = null
    void load()
  } else work?.abort()
}, { immediate: true })
onBeforeUnmount(() => work?.abort())

function reasonOf(e: unknown): string {
  const status = (e as { statusCode?: number }).statusCode
  if (status === 429) return t('presentation.error.busy')
  if (status === 404 || status === 403) return t('presentation.error.no_access')
  return t('presentation.error.failed')
}

async function make() {
  const mine = new AbortController()
  work = mine
  const { signal } = mine
  error.value = ''
  try {
    drawn.value = { done: 0, total: 0 }
    step.value = 'file'
    const { export: made0, pictures } = await api<PresentationCreated>(`${props.path}/presentation`, { method: 'POST', body: { parts: picked.value, shorten: shorten.value, ...(props.n ? { n: props.n } : {}) } })
    made.value = made0
    const at = `/presentations/${made0.id}`
    if (pictures.length) step.value = 'pictures'
    drawn.value = { done: 0, total: pictures.length }
    const width = screenWidth(pictures.filter(p => p.kind === 'screen').length)
    for (const p of pictures) {
      signal.throwIfAborted()
      try {
        const pic = p.code
          ? await diagramPicture(p.code, signal)
          : await screenPicture(await documentScreen(() => api<WorkspaceDocScreen>(`${at}/pictures/${p.key}`), signal, width))
        await api(`${at}/pictures/${p.key}`, { method: 'PUT', body: pic.png, headers: { 'content-type': 'image/png' }, query: { meta: JSON.stringify(pic.meta) } })
      } catch (e) {
        // One picture that cannot be drawn is named on its slide; the rest of the presentation is still made.
        signal.throwIfAborted()
        console.warn('presentation picture', p.key, e)
      }
      drawn.value = { ...drawn.value, done: drawn.value.done + 1 }
    }
    signal.throwIfAborted()
    step.value = 'file'
    made.value = await api<PresentationState>(`${at}/start`, { method: 'POST' })
    while (made.value.state === 'queued' || made.value.state === 'working') {
      await new Promise(r => setTimeout(r, 1000))
      signal.throwIfAborted()
      made.value = await api<PresentationState>(at)
    }
    if (made.value.state !== 'ready') {
      error.value = t(`presentation.error.${made.value.reason ?? 'failed'}`)
      step.value = 'choose'
      return
    }
    step.value = 'ready'
    await save()
  } catch (e) {
    if (signal.aborted) return
    error.value = reasonOf(e)
    step.value = 'choose'
  }
}

async function save() {
  if (!made.value) return
  error.value = ''
  try {
    await downloadPath(`/presentations/${made.value.id}/file`, `${made.value.fileName.replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-|-$/g, '')}.pptx`)
  } catch {
    error.value = t('presentation.error.download')
  }
}
function close() {
  work?.abort()
  emit('update:modelValue', false)
}
</script>

<template>
  <AppDialog :model-value="modelValue" :title="t('presentation.title')" size="form" scrollable :persistent="busy" data-testid="presentation-dialog" @update:model-value="close">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="presentation-error">{{ error }}</v-alert>
    <div v-if="loadFailed" class="d-flex align-center ga-3">
      <span>{{ t('presentation.loadFailed') }}</span>
      <v-btn variant="text" color="primary" @click="load">{{ t('presentation.again') }}</v-btn>
    </div>
    <v-skeleton-loader v-else-if="!options" type="list-item-two-line, list-item@3" />
    <template v-else>
      <p class="text-body-2 mb-1" data-testid="presentation-version">{{ t('presentation.from', { version: options.versionLabel }) }}</p>
      <v-alert v-if="options.outdated && step === 'choose'" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="presentation-outdated">{{ t('presentation.outdated') }}</v-alert>
      <template v-if="step === 'choose'">
        <p class="text-body-2 text-medium-emphasis mb-3">{{ t('presentation.hint') }}</p>
        <p v-if="!options.parts.length" data-testid="presentation-empty">{{ t('presentation.empty') }}</p>
        <fieldset v-else class="present-parts">
          <legend class="text-body-2 font-weight-medium">{{ t('presentation.parts') }}</legend>
          <v-checkbox v-for="p in options.parts" :key="p.part" v-model="picked" :value="p.part" density="compact" hide-details :data-testid="`presentation-part-${p.part}`">
            <template #label>{{ t(`presentation.part.${p.part}`) }}<span class="present-parts__n">{{ p.count }}</span></template>
          </v-checkbox>
        </fieldset>
        <template v-if="options.ai !== 'requester'">
          <v-switch v-model="shorten" :disabled="options.ai !== 'available'" color="primary" density="compact" hide-details :label="t('presentation.shorten')" class="mt-2" data-testid="presentation-shorten" />
          <p class="text-caption text-medium-emphasis">{{ t(options.ai === 'available' ? 'presentation.shortenHint' : `presentation.noAi.${options.ai}`) }}</p>
        </template>
      </template>
      <div v-else-if="busy" aria-live="polite" class="py-4" data-testid="presentation-progress">
        <p class="mb-2">{{ progress }}</p>
        <v-progress-linear :model-value="percent" :indeterminate="step === 'file'" color="primary" height="6" rounded />
        <p class="text-caption text-medium-emphasis mt-2">{{ t('presentation.keepOpen') }}</p>
      </div>
      <div v-else class="py-2" aria-live="polite" data-testid="presentation-ready">
        <p class="d-flex align-center ga-2 mb-1"><v-icon icon="mdi-check-circle-outline" color="success" />{{ t('presentation.ready', { n: made?.slides ?? 0 }) }}</p>
        <p v-if="made?.missing" class="text-body-2">{{ t('presentation.missing', { n: made.missing }) }}</p>
        <p v-if="made?.shorten === 'used'" class="text-body-2">{{ t('presentation.shortened') }}</p>
        <p v-else-if="made?.shorten === 'unavailable'" class="text-body-2">{{ t('presentation.notShortened') }}</p>
        <p class="text-caption text-medium-emphasis">{{ t('presentation.kept') }}</p>
      </div>
    </template>
    <template #actions>
      <v-btn variant="text" data-testid="presentation-close" @click="close">{{ t(step === 'ready' ? 'common.close' : 'common.cancel') }}</v-btn>
      <v-btn v-if="step === 'ready'" color="primary" variant="flat" prepend-icon="mdi-download" data-testid="presentation-save" @click="save">{{ t('presentation.download') }}</v-btn>
      <v-btn v-else color="primary" variant="flat" :loading="busy" :disabled="!options || (options.parts.length > 0 && !picked.length)" data-testid="presentation-make" @click="make">{{ t('presentation.make') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.present-parts { border: 0; padding: 0; margin: 0; }
.present-parts legend { padding: 0; margin-bottom: 4px; }
.present-parts__n { margin-left: 8px; font-size: 12px; line-height: 20px; min-width: 20px; padding: 0 6px; text-align: center; border-radius: 999px; background: rgb(var(--v-theme-surface-light)); font-variant-numeric: tabular-nums; }
</style>
