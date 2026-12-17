<script setup lang="ts">
import type { RequesterAsk } from '@yoda/shared'

/**
 * 1.94.0: the requester's answers to the questions the BA sent from the requirements workspace: each question with what
 * it holds up in plain words, an answer box and "let the team decide"; read-only once answered or closed. Only what
 * `ask` carries (core never sends the rest of the workspace).
 */
const props = defineProps<{ ask: RequesterAsk; sending?: boolean; sendError?: string }>()
const emit = defineEmits<{ submit: [answers: { id: string; answer: string; teamDecides: boolean }[]] }>()
const { t } = useI18n()
const { dateTime } = useDateFormat()
const answers = reactive<Record<string, { answer: string; teamDecides: boolean }>>({})
watchEffect(() => {
  for (const q of props.ask.questions) answers[q.id] ??= { answer: '', teamDecides: false }
})
const ready = computed(() => Object.values(answers).some((a) => a.answer.trim() || a.teamDecides))
function submit() {
  if (!ready.value) return
  emit('submit', props.ask.questions.map((q) => ({ id: q.id, answer: answers[q.id]?.answer ?? '', teamDecides: answers[q.id]?.teamDecides ?? false })))
}
</script>

<template>
  <div class="qa-form">
      <v-alert v-if="ask.state === 'closed'" type="info" variant="tonal" class="mb-4" data-testid="ask-closed">{{ t('askPage.closed') }}</v-alert>
      <v-alert v-else-if="ask.state === 'answered'" type="success" variant="tonal" class="mb-4" data-testid="ask-answered">
        {{ t('askPage.thanks', { date: ask.answeredAt ? dateTime(ask.answeredAt) : '' }) }}
      </v-alert>
      <div v-else class="qa-intro text-body-2 mb-4">
        <p class="mb-1">{{ t('askPage.intro', { who: ask.askedBy ?? t('answers.askedBy'), n: ask.questions.length }) }}</p>
        <p v-if="ask.note" class="qa-note mb-0" data-testid="ask-note">“{{ ask.note }}”</p>
      </div>

      <div class="qa-list">
        <v-card v-for="(q, i) in ask.questions" :key="q.id" class="qa-q" data-testid="ask-question">
          <div class="card-head">
            <span class="qa-q__n tabular-nums">{{ i + 1 }}</span>
            <h2 class="text-subtitle-1 qa-q__text">{{ q.question }}</h2>
          </div>
          <div class="card-body">
            <div v-if="q.blocks.length" class="qa-blocks">
              <div class="text-caption text-medium-emphasis mb-1">{{ t('askPage.about') }}</div>
              <div v-for="b in q.blocks" :key="b.id" class="qa-block" data-testid="ask-block">
                <div class="text-body-2 font-weight-medium">{{ b.title }}</div>
                <div v-for="(l, j) in b.lines" :key="j" class="text-body-2 text-medium-emphasis">{{ l }}</div>
              </div>
            </div>
            <template v-if="ask.state === 'open' && answers[q.id]">
              <v-textarea
                v-model="answers[q.id]!.answer"
                :label="t('askPage.answer')"
                :disabled="answers[q.id]!.teamDecides"
                rows="2"
                auto-grow
                maxlength="2000"
                hide-details="auto"
                data-testid="ask-answer"
              />
              <CheckRow v-model="answers[q.id]!.teamDecides" class="mt-2" data-testid="ask-team-decides">{{ t('askPage.teamDecides') }}</CheckRow>
            </template>
            <div v-else-if="q.answer !== null || q.teamDecides" class="qa-given text-body-2" data-testid="ask-given">
              <v-icon icon="mdi-check-circle-outline" size="16" color="success" aria-hidden="true" />
              <span>{{ q.teamDecides ? t('askPage.leftToTeam') : q.answer || t('askPage.notAnswered') }}</span>
            </div>
            <div v-else class="text-body-2 text-medium-emphasis">{{ t('askPage.notAnswered') }}</div>
          </div>
        </v-card>
      </div>

      <div v-if="ask.state === 'open'" class="qa-actions">
        <v-alert v-if="sendError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="ask-error">{{ sendError }}</v-alert>
        <p class="text-caption text-medium-emphasis mb-2">{{ t('askPage.sendHint') }}</p>
        <v-btn color="primary" size="large" :disabled="!ready" :loading="sending" class="qa-send" data-testid="ask-send" @click="submit">{{ t('askPage.send') }}</v-btn>
      </div>
  </div>
</template>

<style scoped>
.qa-form { max-width: 820px; }
.qa-intro { padding: 12px 16px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); }
.qa-note { font-style: italic; overflow-wrap: anywhere; }
.qa-list { display: flex; flex-direction: column; gap: 16px; }
.qa-q .card-head { display: flex; align-items: flex-start; justify-content: flex-start; flex-wrap: nowrap; gap: 10px; }
.qa-q__n { flex: none; display: inline-grid; place-items: center; width: 24px; height: 24px; border-radius: 50%; background: rgb(var(--v-theme-warning-soft)); color: rgb(var(--v-theme-warning)); font-size: 13px; font-weight: 600; }
.qa-q__text { flex: 1 1 auto; min-width: 0; margin: 0; font-weight: 600; text-align: left; overflow-wrap: anywhere; }
.qa-blocks { margin-bottom: 12px; padding: 10px 12px; border-left: 3px solid rgba(var(--v-border-color), 0.3); background: rgb(var(--v-theme-surface-light)); border-radius: 0 6px 6px 0; }
.qa-block + .qa-block { margin-top: 8px; }
.qa-block div { overflow-wrap: anywhere; }
.qa-given { display: flex; gap: 6px; align-items: flex-start; overflow-wrap: anywhere; }
.qa-actions { margin-top: 20px; }
@media (max-width: 599px) {
  .qa-send { width: 100%; }
}
</style>
