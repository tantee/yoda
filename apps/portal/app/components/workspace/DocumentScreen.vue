<script setup lang="ts">
import { computed, ref, useApi, useI18n, watch } from '#imports'
import type { WorkspaceDocScreen } from '@yoda/shared'
import { documentScreen } from '~/utils/documentScreen'

const props = defineProps<{ workspaceId?: string; taskId?: string; roundId: string; alt: string }>()
const emit = defineEmits<{ loading: []; loaded: [image: string | null] }>()
const { t } = useI18n()
const api = useApi()
const url = computed(() => {
  const base = props.taskId ? `/tasks/${props.taskId}` : `/workspaces/${props.workspaceId}`
  return `${base}/document-screens/${props.roundId}`
})
const image = ref('')
const failed = ref(false)
const actual = ref(false)
const viewport = ref<HTMLElement | null>(null)
const width = ref(0)
const naturalWidth = ref(0)
const canZoom = computed(() => naturalWidth.value > width.value)
watch(viewport, (el, _, cleanup) => {
  if (!el) return
  const observer = new ResizeObserver(() => { width.value = el.clientWidth })
  observer.observe(el)
  cleanup(() => observer.disconnect())
})
const retry = ref(0)
watch([url, retry], async ([path], _, cleanup) => {
  const controller = new AbortController()
  const { signal } = controller
  cleanup(() => controller.abort())
  emit('loading')
  image.value = ''
  failed.value = actual.value = false
  try {
    const png = await documentScreen(() => api<WorkspaceDocScreen>(path, { signal, timeout: 15000 }), signal)
    if (signal.aborted) return
    image.value = png
    emit('loaded', png)
  } catch {
    if (signal.aborted) return
    failed.value = true
    emit('loaded', null)
  }
}, { immediate: true })
</script>

<template>
  <figure class="doc-screen" data-testid="doc-screen">
    <template v-if="image">
      <button v-if="canZoom" type="button" class="doc-screen__toggle" :aria-pressed="actual" @click="actual = !actual">
        <v-icon :icon="actual ? 'mdi-fit-to-page-outline' : 'mdi-magnify-plus-outline'" size="18" />
        {{ t(actual ? 'agentTasks.mockup.viewer.fit' : 'workspace.doc.actual') }}
      </button>
      <div ref="viewport" class="doc-screen__scroll" :tabindex="canZoom && actual ? 0 : undefined">
        <img :src="image" :alt="alt" :class="{ actual }" @load="naturalWidth = ($event.target as HTMLImageElement).naturalWidth" />
      </div>
    </template>
    <v-alert v-else-if="failed" type="warning" variant="tonal" density="compact">
      {{ t(workspaceId ? 'workspace.doc.pictureFailed' : 'workspace.screens.loadFailed', { screen: alt }) }}
      <v-btn variant="text" size="small" @click="retry++">{{ t('workspace.doc.retry') }}</v-btn>
    </v-alert>
    <v-skeleton-loader v-else type="image" />
  </figure>
</template>

<style scoped>
.doc-screen { margin: 0 0 8px; min-width: 0; break-inside: avoid; }
.doc-screen__toggle { display: flex; align-items: center; gap: 4px; margin: 0 0 4px auto; color: rgb(var(--v-theme-primary)); font-size: .875rem; }
.doc-screen__scroll { overflow: auto; border: 1px solid rgba(var(--v-theme-on-surface), .18); border-radius: 6px; }
.doc-screen img { display: block; margin: auto; max-width: 100%; height: auto; }
.doc-screen img.actual { max-width: none; }
@media print { .doc-screen__toggle { display: none; } .doc-screen img.actual { max-width: 100%; } }
</style>
