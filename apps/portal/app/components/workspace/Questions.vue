<script setup lang="ts">
import { computed, useI18n } from '#imports'
import { openQuestions, shown, type WorkspaceModel, type WorkspaceView } from '@yoda/shared'

/**
 * Open questions (§8.2), linked to the requester's questions task: its answers the model lacks come in as a version
 * (one click). `full` lists the answered ones too (the คำถาม tab).
 */
const props = defineProps<{ model: WorkspaceModel; questionsTask: WorkspaceView['questionsTask']; canEdit: boolean; full?: boolean; busy?: boolean }>()
const emit = defineEmits<{ open: [id: string]; add: []; importAnswers: [] }>()
const { t } = useI18n()
const open = computed(() => openQuestions(props.model))
const answered = computed(() => props.model.questions.filter((q) => shown(q.answer).trim()))
</script>

<template>
  <section class="ws-card" data-testid="ws-questions">
    <header class="ws-card__head">
      <v-icon icon="mdi-help-circle-outline" size="18" color="warning-dot" aria-hidden="true" />
      <h2 class="text-subtitle-2">{{ t('workspace.questions.title', { n: open.length }) }}</h2>
      <v-btn v-if="canEdit" size="small" variant="text" color="primary" prepend-icon="mdi-plus" class="ml-auto" @click="emit('add')">{{ t('workspace.questions.add') }}</v-btn>
    </header>
    <div class="ws-card__body">
      <div v-if="questionsTask" class="ws-qtask text-body-2" data-testid="ws-questions-task">
        <v-icon icon="mdi-account-question-outline" size="16" aria-hidden="true" />
        <NuxtLink :to="`/todo/${questionsTask.id}`">{{ t('workspace.questions.task') }}</NuxtLink>
        <span class="text-medium-emphasis">· {{ t(`workspace.questions.taskState.${questionsTask.state === 'accepted' ? 'answered' : 'waiting'}`) }}</span>
        <v-btn
          v-if="canEdit && questionsTask.newAnswers"
          size="x-small"
          variant="tonal"
          color="primary"
          class="ml-auto"
          :loading="busy"
          data-testid="ws-import-answers"
          @click="emit('importAnswers')"
        >{{ t('workspace.questions.import', { n: questionsTask.newAnswers }) }}</v-btn>
      </div>
      <p v-if="!open.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('workspace.questions.none') }}</p>
      <ul class="ws-qlist">
        <li v-for="q in open" :key="q.id">
          <button type="button" class="ws-q" data-testid="ws-question" @click="emit('open', q.id)">
            <span class="ws-q__id">{{ q.id }}</span>
            <span class="text-body-2">{{ shown(q.title) }}</span>
            <span class="text-caption text-medium-emphasis">
              {{ t(`workspace.questions.to.${q.to}`) }}<template v-if="q.blocks.length"> · {{ t('workspace.questions.blocks', { ids: q.blocks.join(', ') }) }}</template>
            </span>
          </button>
        </li>
      </ul>
      <template v-if="full && answered.length">
        <h3 class="text-body-2 font-weight-medium mt-4 mb-2">{{ t('workspace.questions.answered', { n: answered.length }) }}</h3>
        <ul class="ws-qlist">
          <li v-for="q in answered" :key="q.id">
            <button type="button" class="ws-q ws-q--done" @click="emit('open', q.id)">
              <span class="ws-q__id">{{ q.id }}</span>
              <span class="text-body-2">{{ shown(q.title) }}</span>
              <span class="text-body-2 ws-q__answer">{{ shown(q.answer) }}</span>
            </button>
          </li>
        </ul>
      </template>
    </div>
  </section>
</template>

<style scoped>
.ws-qtask { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 8px 10px; margin-bottom: 10px; border-radius: 6px; background: rgb(var(--v-theme-surface-light)); }
.ws-qlist { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
.ws-q { width: 100%; text-align: left; display: grid; gap: 2px; background: none; border: 0; border-left: 3px solid #B07800; padding: 4px 10px; cursor: pointer; border-radius: 0 6px 6px 0; }
.ws-q:hover, .ws-q:focus-visible { background: rgb(var(--v-theme-surface-light)); }
.ws-q--done { border-left-color: #2F8A4F; }
.ws-q__id { font-family: ui-monospace, monospace; font-size: 11px; color: rgb(var(--v-theme-on-surface), 0.6); }
.ws-q__answer { color: rgb(var(--v-theme-success)); }
</style>
