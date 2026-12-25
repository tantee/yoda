<script setup lang="ts">
import { viewText, type TaskAiDraftResponse } from '@yoda/shared'
import { computed, ref, useI18n, watch } from '#imports'
import AiDraft from '../AiDraft.vue'
import AppDialog from '../AppDialog.vue'
import MarkdownView from '../MarkdownView.vue'

/**
 * The AI's draft of this task (docs/design/task-ai-draft.md): what it wrote, to read, use, draft again or discard. For
 * a review or an approval it holds findings, never a decision. `typed`: the person has work of their own, so using the
 * draft asks first; `used`: the draft is in their work and can still be undone.
 */
const props = defineProps<{
  help: TaskAiDraftResponse
  decision?: boolean
  requester?: boolean
  typed?: boolean
  used?: boolean
  busy?: boolean
  failed?: boolean
}>()
const emit = defineEmits<{ use: []; undo: []; redraft: []; discard: [] }>()
const { t, locale } = useI18n()

const draft = computed(() => props.help.draft)
/** A review of code: the merge requests have moved on, or nobody knows which code it read (before 1.122.2). */
const stale = computed(() => (draft.value?.code?.outdated ? (draft.value.code.merges.length ? 'outdated' : 'unrecorded') : null))
const working = computed(() => props.help.state === 'pending' || props.help.state === 'runner')
const body = computed(() => (draft.value ? [draft.value.text, draft.value.data ? viewText(draft.value.data, locale.value === 'en' ? 'en' : 'th') : ''].filter(Boolean).join('\n\n') : ''))
const title = computed(() => t(props.requester ? 'taskView.aiDraft.titleRequester' : props.decision ? 'taskView.aiDraft.titleDecision' : 'taskView.aiDraft.title'))
const shown = computed(() => !!draft.value || working.value || !!props.help.reason || (props.help.mine && props.help.runsLeft > 0))

/** Folded once it is in the person's work: they read it there. */
const open = ref(!props.used)
watch(() => props.used, (v) => {
  open.value = !v
})

const asking = ref(false)
function use() {
  if (props.typed) asking.value = true
  else emit('use')
}
function replace() {
  asking.value = false
  emit('use')
}
</script>

<template>
  <section v-if="shown" :aria-label="title" data-testid="task-ai-draft">
    <div v-if="working" class="task-ai__line" role="status" data-testid="task-ai-draft-working">
      <v-progress-circular indeterminate size="16" width="2" color="ai" aria-hidden="true" />
      <span>{{ t(help.state === 'runner' ? 'taskView.aiDraft.runner' : 'taskView.aiDraft.pending') }}</span>
    </div>
    <div v-else-if="!draft" class="task-ai__line" data-testid="task-ai-draft-none">
      <v-icon icon="mdi-creation-outline" size="18" color="ai" aria-hidden="true" />
      <span v-if="help.reason" data-testid="task-ai-draft-reason">{{ t(`taskView.aiDraft.reason.${help.reason}`) }}</span>
      <v-btn v-if="help.mine && help.runsLeft > 0" size="small" variant="text" color="primary" :loading="busy" data-testid="task-ai-draft-redraft" @click="emit('redraft')">
        {{ t('taskView.aiDraft.ask') }}
      </v-btn>
    </div>

    <AiDraft v-if="draft" :confidence="draft.confidence" :missing="open ? draft.missing : []" :meta="draft.byRunner ? t('taskView.aiDraft.byRunner') : undefined">
      <template #actions>
        <v-btn size="small" variant="text" :aria-expanded="open" data-testid="task-ai-draft-toggle" @click="open = !open">
          {{ t(open ? 'taskView.aiDraft.hide' : 'taskView.aiDraft.show') }}
        </v-btn>
      </template>
      <h2 class="text-subtitle-2 mb-1">{{ title }}</h2>
      <p class="text-body-2 text-medium-emphasis mb-2" role="status">
        {{ used ? t('taskView.aiDraft.used') : t(decision ? 'taskView.aiDraft.checkDecision' : 'taskView.aiDraft.check') }}
      </p>
      <p v-if="help.reason && !working" class="text-body-2 mb-2" data-testid="task-ai-draft-reason">{{ t(`taskView.aiDraft.reason.${help.reason}`) }}</p>
      <v-alert v-if="stale" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="task-ai-draft-outdated">{{ t(`taskView.aiDraft.${stale}`) }}</v-alert>
      <div v-if="open" class="task-ai__body" data-testid="task-ai-draft-body"><MarkdownView :source="body" /></div>
      <div v-if="help.mine" class="task-ai__actions">
        <v-btn v-if="used" size="small" variant="outlined" prepend-icon="mdi-undo" :disabled="busy" data-testid="task-ai-draft-undo" @click="emit('undo')">{{ t('taskView.aiDraft.undo') }}</v-btn>
        <v-btn v-else size="small" color="primary" variant="flat" prepend-icon="mdi-arrow-down" :disabled="busy" data-testid="task-ai-draft-use" @click="use">
          {{ t(decision && !draft.data ? 'taskView.aiDraft.useDecision' : 'taskView.aiDraft.use') }}
        </v-btn>
        <v-btn v-if="help.runsLeft > 0 && !working" size="small" variant="text" color="primary" :disabled="busy" data-testid="task-ai-draft-redraft" @click="emit('redraft')">{{ t('taskView.aiDraft.redraftLeft', { n: help.runsLeft }) }}</v-btn>
        <v-btn size="small" variant="text" :disabled="busy" data-testid="task-ai-draft-discard" @click="emit('discard')">{{ t('taskView.aiDraft.discard') }}</v-btn>
      </div>
    </AiDraft>
    <p v-if="failed" class="text-body-2 text-error mt-1" role="alert" data-testid="task-ai-draft-failed">{{ t('taskView.aiDraft.failed') }}</p>

    <AppDialog v-model="asking" :title="t('taskView.aiDraft.replaceTitle')" data-testid="task-ai-draft-replace">
      <p class="text-body-2">{{ t('taskView.aiDraft.replaceText') }}</p>
      <template #actions>
        <v-btn variant="text" autofocus data-testid="task-ai-draft-keep" @click="asking = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" data-testid="task-ai-draft-replace-yes" @click="replace">{{ t('taskView.aiDraft.replace') }}</v-btn>
      </template>
    </AppDialog>
  </section>
</template>

<style scoped>
.task-ai__line { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: .875rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.task-ai__line + :deep(.ai-draft) { margin-top: 8px; }
.task-ai__body { overflow-wrap: anywhere; min-width: 0; }
.task-ai__actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
</style>
