<script setup lang="ts">
import type { AgentArtifact } from '@yoda/shared'

/**
 * A file an agent task handed back, shown in place (§9): Markdown rendered, HTML (a deck, a document) in a sandboxed
 * frame with no scripts and no network, SVG as an image, a PDF in the browser's viewer, Mermaid and CSV as text. An
 * office file shows its PDF preview when the runner made one; otherwise it is download only. Bytes are fetched with
 * the bearer token (never a token in a URL) and shown through object URLs.
 */
const props = defineProps<{ modelValue: boolean; artifact: AgentArtifact | null; preview?: AgentArtifact | null }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()

const { t } = useI18n()
const { fetchBlob, download } = useUpload()
const loading = ref(false)
const error = ref('')
const text = ref('')
const url = ref('')
/** What is shown: the file itself, or its PDF preview (office files). */
const shown = computed(() => {
  const a = props.artifact
  if (!a) return null
  if (['docx', 'pptx', 'xlsx'].includes(a.format)) return props.preview ?? null
  // A zip (a UI mockup's prototype) is download only.
  if (a.format === 'zip') return null
  return a
})
const kind = computed(() => shown.value?.format ?? null)
const MEDIA_TYPES: Record<string, string> = { pdf: 'application/pdf', svg: 'image/svg+xml', png: 'image/png', webm: 'video/webm' }

function clear() {
  if (url.value) URL.revokeObjectURL(url.value)
  url.value = ''
  text.value = ''
}

async function load() {
  clear()
  error.value = ''
  const a = shown.value
  if (!a) return
  loading.value = true
  try {
    const blob = await fetchBlob(a.id)
    if (['md', 'html', 'mermaid', 'csv'].includes(a.format)) text.value = await blob.text()
    else url.value = URL.createObjectURL(new Blob([blob], { type: MEDIA_TYPES[a.format] ?? 'image/svg+xml' }))
  } catch (e) {
    error.value = t((e as { key?: string }).key ?? 'errors.generic')
  } finally {
    loading.value = false
  }
}
watch(() => [props.modelValue, props.artifact?.id], ([open]) => {
  if (open) void load()
  else clear()
}, { immediate: true })
onBeforeUnmount(clear)

async function save() {
  if (!props.artifact) return
  try {
    await download(props.artifact.id, props.artifact.fileName)
  } catch (e) {
    error.value = t((e as { key?: string }).key ?? 'errors.generic')
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    size="editor"
    :title="artifact?.title ?? ''"
    scrollable
    data-testid="artifact-preview"
    @update:model-value="v => emit('update:modelValue', v)"
  >
    <p v-if="artifact" class="text-caption text-medium-emphasis mb-2">
      {{ artifact.fileName }}
      <v-chip v-if="artifact.draft" size="x-small" color="warning" variant="tonal" class="ml-1">{{ t('agentTasks.files.draft') }}</v-chip>
      <v-chip size="x-small" variant="tonal" class="ml-1">{{ t('agentTasks.files.byRunner') }}</v-chip>
    </p>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2">{{ error }}</v-alert>
    <v-progress-linear v-if="loading" indeterminate class="mb-2" />
    <template v-else-if="shown">
      <MarkdownView v-if="kind === 'md'" :source="text" data-testid="artifact-md" />
      <iframe v-else-if="kind === 'html'" :srcdoc="text" sandbox="" class="artifact-frame" :title="artifact?.title" data-testid="artifact-html" />
      <img v-else-if="(kind === 'svg' || kind === 'png') && url" :src="url" :alt="artifact?.title" class="artifact-img" :data-testid="`artifact-${kind}`">
      <video v-else-if="kind === 'webm' && url" :src="url" controls class="artifact-img" data-testid="artifact-video" />
      <iframe v-else-if="kind === 'pdf' && url" :src="url" class="artifact-frame" :title="artifact?.title" data-testid="artifact-pdf" />
      <pre v-else class="artifact-text" data-testid="artifact-text">{{ text }}</pre>
      <p v-if="shown !== artifact" class="text-caption text-medium-emphasis mt-1 mb-0">{{ t('agentTasks.files.previewNote') }}</p>
    </template>
    <p v-else class="text-body-2 text-medium-emphasis" data-testid="artifact-no-preview">{{ t('agentTasks.files.noPreview') }}</p>
    <template #actions>
      <v-btn variant="text" @click="emit('update:modelValue', false)">{{ t('common.close') }}</v-btn>
      <v-btn color="primary" variant="flat" prepend-icon="mdi-download" data-testid="artifact-download" @click="save">{{ t('agentTasks.files.download') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.artifact-frame { width: 100%; height: 70vh; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 4px; background: #fff; }
.artifact-img { max-width: 100%; height: auto; background: #fff; }
.artifact-text { max-height: 70vh; overflow: auto; padding: 8px; font-size: .8125rem; background: rgba(128, 128, 128, 0.12); border-radius: 4px; white-space: pre-wrap; }
</style>
