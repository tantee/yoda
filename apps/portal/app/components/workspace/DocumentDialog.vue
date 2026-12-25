<script setup lang="ts">
import { computed, nextTick, reactive, ref, useI18n, watch } from '#imports'
import { withScreenImages, type WaitingDraft, type WorkspaceDocument } from '@yoda/shared'

/**
 * The SRS (§9): made by code from the agreed version (the AI writes only a short introduction), checked before it is
 * handed in, and handed in as the BA task's result (the requirements form kept for the steps after).
 */
const props = defineProps<{
  modelValue: boolean
  doc: WorkspaceDocument | null
  workspaceId?: string
  loading: boolean
  /** The version is agreed and the viewer holds the task: the hand-off is offered. */
  canHandOff: boolean
  agreed: boolean
  busy: boolean
  error: string
  /** Files or an AI's result in the person's task draft that the hand-off would delete: they confirm first. */
  waiting?: WaitingDraft | null
  /** The design document (1.92.0) has its own title and checks. */
  kind?: 'requirements' | 'design'
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; handoff: [dropDraft?: string[], outdated?: string]; update: [state: string]; download: [markdown: string] }>()
const { t } = useI18n()
/**
 * The SRS as the server cut it: Markdown, and the diagrams it made by code from the model. Nothing in the Markdown is
 * ever drawn as a diagram (model text that looks like a Mermaid fence stays text).
 */
const parts = computed(() => props.doc?.parts ?? [])
const screens = computed(() => parts.value.filter((p) => p.kind === 'screen'))
const images = reactive(new Map<string, string>())
const pending = computed(() => screens.value.some((p) => !images.has(p.key)))
watch(() => props.doc, () => images.clear())

/** 1.125.1: an out-of-date document asks once more before it is handed in; `seen` is the state the person chose to send. */
const asking = ref(false)
const seen = ref<string | undefined>()
watch([() => props.modelValue, () => props.doc?.behind?.state], () => {
  asking.value = false
  seen.value = undefined
})
/** The question stands at the top of a long document: bring the person to it. */
const notice = ref<HTMLElement | null>(null)
function ask() {
  asking.value = true
  nextTick(() => {
    notice.value?.scrollIntoView?.({ block: 'nearest' })
    notice.value?.focus({ preventScroll: true })
  })
}
function send() {
  if (props.doc?.behind && seen.value !== props.doc.behind.state) return ask()
  emit('handoff', undefined, seen.value)
}
/** A refusal is answered under the document, which may be long: show it. */
const answer = ref<HTMLElement | null>(null)
watch([() => props.error, () => props.waiting], ([e, w]) => {
  if (e || w) nextTick(() => answer.value?.scrollIntoView?.({ block: 'nearest' }))
})
function sendOlder() {
  seen.value = props.doc?.behind?.state
  asking.value = false
  send()
}

function download() {
  if (!props.doc || pending.value) return
  emit('download', screens.value.length ? withScreenImages(props.doc.markdown, images) : props.doc.markdown)
}
</script>

<template>
  <AppDialog :model-value="modelValue" :title="t(kind === 'design' ? 'workspace.design.docTitle' : 'workspace.doc.title', { n: doc?.n ?? '' })" :size="screens.length ? 'document' : 'editor'" :busy="busy" scrollable data-testid="ws-document" @update:model-value="(v: boolean) => emit('update:modelValue', v)">
    <v-skeleton-loader v-if="loading" type="article, paragraph@3" />
    <template v-else-if="doc">
      <div v-if="doc.behind" ref="notice" class="mb-4" tabindex="-1">
        <WorkspaceBehind :sending="asking" :behind="doc.behind" :kind="kind" :busy="busy" @update="emit('update', doc.behind.state)" @send="sendOlder" />
      </div>
      <ul class="ws-checks" data-testid="ws-doc-checks">
        <li v-for="c in doc.checks" :key="c.key" class="text-body-2">
          <v-icon :icon="c.ok ? 'mdi-check-circle' : 'mdi-alert-circle-outline'" :color="c.ok ? 'success' : 'warning-dot'" size="18" aria-hidden="true" />
          {{ t(`workspace.doc.check.${kind === 'design' && c.key !== 'agreed' && c.key !== 'questions' ? `design.${c.key}` : c.key}`, { count: c.count, total: c.total }) }}
        </li>
      </ul>
      <p v-if="doc.aiIntro" class="text-caption text-medium-emphasis mb-2"><v-icon icon="mdi-creation-outline" size="14" color="ai" aria-hidden="true" /> {{ t('workspace.doc.aiIntro') }}</p>
      <article class="ws-doc">
        <template v-for="(p, i) in parts" :key="i">
          <MarkdownView v-if="p.kind === 'md'" :source="p.text" :links="false" />
          <WorkspaceDocumentScreen
            v-else-if="p.kind === 'screen'"
            :workspace-id="workspaceId"
            :round-id="p.roundId"
            :alt="p.alt"
            @loading="images.delete(p.key)"
            @loaded="images.set(p.key, $event ?? '')"
          />
          <WorkspaceMermaid v-else :code="p.code" :label="t('workspace.diagram.title')" class="my-3" />
        </template>
      </article>
    </template>
    <div ref="answer">
      <v-alert v-if="error" type="warning" variant="tonal" density="compact" class="mt-3" data-testid="ws-doc-error">{{ error }}</v-alert>
      <TaskWaitingDraft v-if="waiting" :waiting="waiting" :busy="busy" class="mt-3" @confirm="(ids: string[]) => emit('handoff', ids, seen)" />
    </div>
    <template #start>
      <v-btn v-if="doc" variant="text" prepend-icon="mdi-download" :loading="pending" @click="download">{{ t('workspace.doc.download') }}</v-btn>
    </template>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.close') }}</v-btn>
      <v-tooltip v-if="canHandOff" :disabled="agreed" :text="t('workspace.doc.agreeFirst')" location="top">
        <template #activator="{ props: p }">
          <span v-bind="p">
            <v-btn color="primary" variant="flat" prepend-icon="mdi-send-check-outline" :loading="busy" :disabled="!doc || !agreed" data-testid="ws-handoff" @click="send">{{ t('workspace.doc.handoff') }}</v-btn>
          </span>
        </template>
      </v-tooltip>
    </template>
  </AppDialog>
</template>

<style scoped>
.ws-checks { list-style: none; padding: 12px; margin: 0 0 16px; display: grid; gap: 6px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); }
.ws-checks li { display: flex; align-items: center; gap: 8px; }
.ws-doc { border: 1px solid rgb(var(--v-theme-on-surface), 0.1); border-radius: 8px; padding: 16px 20px; }
</style>
