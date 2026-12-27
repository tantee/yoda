<script setup lang="ts">
import { decisionNeedsText, type Discussion } from '@yoda/shared'
import { voteShares } from '~/utils/discussions'

/**
 * Record the decision (proposal §8.5): the options as cards with their pros / cons and votes to pick from (or
 * none), and the text. With an option chosen the text is an extra detail that may be left out (1.128.4), unless the
 * option is marked as needing one; without an option it is the decision and is required. Core checks the same rule.
 */
const props = defineProps<{
  modelValue: boolean
  discussion: Discussion
  /** Decided in this meeting (1.58): the agenda item whose outcome becomes `decided`. */
  agendaItemId?: string | null
  meetingTitle?: string | null
}>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; decided: [] }>()
const { t } = useI18n()
const api = useApi()

const optionKey = ref<string | null>(null)
const decision = ref('')
const busy = ref(false)
const error = ref('')
const tried = ref(false)
const inMeeting = ref(true)
const shares = computed(() => voteShares(props.discussion))
const chosen = computed(() => props.discussion.brief?.options.find(o => o.key === optionKey.value) ?? null)
const needsText = computed(() => decisionNeedsText(chosen.value))
/** What the text field says for the choice made: the decision itself, a required detail, or an optional one. */
const field = computed(() => {
  if (!chosen.value) return { label: 'textRequired', hint: 'textHint', missing: 'textMissing' }
  if (needsText.value) return { label: 'detailRequired', hint: 'detailRequiredHint', missing: 'detailMissing' }
  return { label: 'detailOptional', hint: 'detailHint', missing: '' }
})
const missing = computed(() => needsText.value && !decision.value.trim())
const dirty = computed(() => !!decision.value.trim() || !!optionKey.value)

watch(() => props.modelValue, (open) => {
  if (!open) return
  optionKey.value = null
  inMeeting.value = true
  decision.value = ''
  error.value = ''
  tried.value = false
})
// Another choice asks for something else: nothing is marked missing until the person tries to save it.
watch(optionKey, () => {
  tried.value = false
})

async function submit() {
  tried.value = true
  if (missing.value) return
  busy.value = true
  error.value = ''
  try {
    await api(`/discussions/${props.discussion.id}/decide`, {
      method: 'POST',
      body: {
        ...(decision.value.trim() ? { decision: decision.value.trim() } : {}),
        ...(optionKey.value ? { optionKey: optionKey.value } : {}),
        ...(inMeeting.value && props.agendaItemId ? { agendaItemId: props.agendaItemId } : {}),
      },
    })
    emit('update:modelValue', false)
    emit('decided')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    size="editor"
    :busy="busy"
    :dirty="dirty"
    scrollable
    data-testid="decide-dialog"
    @update:model-value="v => emit('update:modelValue', v)"
  >
    <template #title>{{ t('discussions.decide.titleNamed') }} <em>{{ discussion.question }}</em></template>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="decide-error">{{ error }}</v-alert>
    <fieldset v-if="shares.options.length" class="decide-options">
      <legend class="text-body-2 font-weight-medium mb-2">{{ t('discussions.decide.option') }}</legend>
      <v-radio-group v-model="optionKey" hide-details data-testid="decide-option">
        <label
          v-for="o in shares.options"
          :key="o.key"
          class="decide-card"
          :class="{ 'decide-card--on': optionKey === o.key }"
          :data-key="o.key"
          data-testid="decide-option-card"
        >
          <v-radio :value="o.key" density="compact" />
          <span class="decide-card__body">
            <span class="decide-card__title">
              {{ o.title }}
              <span v-if="o.needsDetail" class="decide-card__detail" data-testid="decide-needs-detail">{{ t('discussions.decide.needsDetail') }}</span>
              <span v-if="o.recommended" class="decide-card__ai">{{ discussion.brief?.source === 'ai' ? t('discussions.brief.aiRecommended') : t('discussions.brief.recommended') }}</span>
            </span>
            <span v-if="o.pros" class="decide-card__pc"><strong>{{ t('discussions.brief.pros') }}:</strong> {{ o.pros }}</span>
            <span v-if="o.cons" class="decide-card__pc"><strong>{{ t('discussions.brief.cons') }}:</strong> {{ o.cons }}</span>
            <span class="decide-card__votes tabular-nums">{{ t('discussions.votes', { n: o.votes }) }} · {{ o.percent }}%</span>
          </span>
        </label>
        <label class="decide-card" :class="{ 'decide-card--on': optionKey === null }">
          <v-radio :value="null" density="compact" />
          <span class="decide-card__body"><span class="decide-card__title">{{ t('discussions.decide.none') }}</span></span>
        </label>
      </v-radio-group>
    </fieldset>
    <v-textarea
      v-model="decision"
      :autofocus="!shares.options.length"
      :label="t(`discussions.decide.${field.label}`)"
      :hint="t(`discussions.decide.${field.hint}`)"
      persistent-hint
      rows="3"
      auto-grow
      class="mt-4"
      :error-messages="tried && missing ? [t(`discussions.decide.${field.missing}`)] : []"
      data-testid="decide-text"
    />
    <v-checkbox v-if="agendaItemId" v-model="inMeeting" :label="t('topicAgenda.decidedIn', { title: meetingTitle ?? '' })" density="compact" hide-details class="mt-2" data-testid="decide-in-meeting" />
    <p class="text-caption text-medium-emphasis mt-2 mb-0">{{ t('topicActions.afterDecide') }}</p>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" data-testid="decide-submit" @click="submit">{{ t('discussions.decide.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.decide-options { border: 0; padding: 0; margin: 0; }
.decide-options :deep(.v-selection-control-group) { display: grid; gap: 8px; }
.decide-card {
  display: flex; align-items: flex-start; gap: 4px; padding: 8px 12px 8px 4px; cursor: pointer;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px;
}
.decide-card--on { border-color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary-soft)); }
.decide-card__body { display: flex; flex-direction: column; gap: 2px; min-width: 0; padding-top: 6px; overflow-wrap: anywhere; }
.decide-card__title { font-weight: 600; }
.decide-card__ai { margin-left: 6px; font-size: .75rem; font-weight: 600; color: rgb(var(--v-theme-ai)); }
.decide-card__detail { margin-left: 6px; font-size: .75rem; font-weight: 500; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.decide-card__pc { font-size: .875rem; white-space: pre-wrap; }
.decide-card__votes { font-size: .8125rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.decide-card :deep(.v-radio) { flex: none; width: auto; }
</style>
