<script setup lang="ts">
import { hasThaiNationalId } from '@yoda/shared'
import { errorParams } from '~/utils/errors'

/**
 * ถามโครงการอื่น (work across projects phase C, 1.112.0, §7.1): a question to another project's people when what it
 * publishes does not answer it. Not a request: it makes no work there and has no deadline; they may answer it, keep the
 * answer as shared knowledge, or turn it into a request. Never patient data (§7.3): a national ID number is refused.
 */
const props = defineProps<{
  modelValue: boolean
  to: { id: string; name: string } | null
  /** The asking project (null: the person picks one of theirs). */
  fromProjectId?: string | null
  /** The person's projects they may ask from (else read from /projects). */
  askFrom?: { id: string; name: string }[] | null
  workItem?: { id: string; title: string } | null
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; sent: [{ id: string }] }>()
const { t } = useI18n()
const api = useApi()
const open = computed({ get: () => props.modelValue, set: (v) => emit('update:modelValue', v) })

const busy = ref(false)
const error = ref('')
const from = ref<string | null>(null)
const question = ref('')
const projects = ref<{ id: string; name: string }[]>([])

watch(open, async (v) => {
  if (!v) return
  error.value = ''
  question.value = ''
  from.value = props.fromProjectId ?? null
  if (!props.fromProjectId) {
    projects.value = props.askFrom
      ? [...props.askFrom]
      : (await api<{ id: string; name: string; status: string; kind?: string }[]>('/projects').catch(() => []))
          .filter((p) => p.status === 'active' && (p.kind ?? 'project') === 'project' && p.id !== props.to?.id)
          .map((p) => ({ id: p.id, name: p.name }))
    from.value = projects.value[0]?.id ?? null
  }
}, { immediate: true })

const patient = computed(() => hasThaiNationalId(question.value))
const ready = computed(() => !!props.to && !!from.value && !!question.value.trim() && !patient.value)

async function send() {
  if (!ready.value || !props.to) return
  busy.value = true
  error.value = ''
  try {
    const res = await api<{ id: string }>(`/projects/${props.to.id}/xp-questions`, {
      method: 'POST',
      body: { fromProjectId: from.value, question: question.value.trim(), ...(props.workItem ? { workItemId: props.workItem.id } : {}) },
    })
    emit('sent', res)
    open.value = false
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" :title="to ? t('xp.ask.title', { name: to.name }) : ''" :busy="busy" :dirty="!!question" data-testid="xp-ask-dialog">
    <div class="d-flex flex-column ga-3">
      <v-alert v-if="error" type="error" variant="tonal" density="compact">{{ error }}</v-alert>
      <p class="text-body-2 text-medium-emphasis">{{ t('xp.ask.hint') }}</p>
      <v-select
        v-if="!fromProjectId"
        v-model="from"
        :items="projects"
        item-title="name"
        item-value="id"
        :label="t('xp.ask.from')"
        :no-data-text="t('xp.ask.noProjects')"
        data-testid="xp-ask-from"
      />
      <div v-if="workItem" class="text-body-2">{{ t('xp.ask.about', { title: workItem.title }) }}</div>
      <v-textarea
        v-model="question"
        :label="t('xp.ask.question')"
        :hint="t('xp.ask.questionHint')"
        persistent-hint
        rows="4"
        auto-grow
        autofocus
        maxlength="4000"
        :error-messages="patient ? [t('xp.ask.patient')] : []"
        data-testid="xp-ask-question"
      />
    </div>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!ready" prepend-icon="mdi-comment-arrow-right-outline" data-testid="xp-ask-submit" @click="send">{{ t('xp.ask.send') }}</v-btn>
    </template>
  </AppDialog>
</template>
