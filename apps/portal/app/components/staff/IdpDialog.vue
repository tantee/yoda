<script setup lang="ts">
import type { HrAiBlock, Idp, IdpAiResult, PlanMember } from '@yoda/shared'
import { aiBlockKey } from '~/utils/competency'
import { hrErrorKey } from '~/utils/staff'

/**
 * แผนพัฒนารายบุคคล (IDP, phase 3, §6.3): the supervisor's text, which the person reads once the plan is approved,
 * and an AI draft asked for on purpose (HR AI: the self-hosted model only, with no name or ID in the prompt). The
 * draft never overwrites the supervisor's text: "use the draft" copies it into the editor. A draft written for an
 * older expectation version is dropped by the server.
 */
const open = defineModel<boolean>({ required: true })
const props = defineProps<{ member: PlanMember; writable: boolean; aiBlock: HrAiBlock | null }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const api = useApi()
const { dateTime } = useDateFormat()

const idp = ref<Idp | null>(null)
const text = ref('')
const busy = ref(false)
const drafting = ref(false)
const error = ref('')
const note = ref('')
watch(open, (v) => {
  if (!v) return
  idp.value = props.member.idp
  text.value = props.member.idp?.humanText ?? ''
  error.value = ''
  note.value = ''
}, { immediate: true })
const dirty = computed(() => !!idp.value && text.value.trim() !== idp.value.humanText)

async function draft() {
  if (!idp.value) return
  drafting.value = true
  error.value = ''
  note.value = ''
  try {
    const r = await api<IdpAiResult>(`/hr/idps/${idp.value.id}/ai-draft`, { method: 'POST' })
    idp.value = r.idp
    if (r.outcome !== 'ready') note.value = t(`staff.idp.outcome.${r.outcome}`)
    emit('changed')
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    drafting.value = false
  }
}

async function save() {
  if (!idp.value) return
  busy.value = true
  error.value = ''
  try {
    idp.value = await api<Idp>(`/hr/idps/${idp.value.id}`, { method: 'PUT', body: { humanText: text.value, version: idp.value.version } })
    emit('changed')
    open.value = false
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" size="editor" :busy="busy || drafting" :dirty="dirty" data-testid="idp-dialog">
    <template #title>{{ t('staff.idp.titleFor', { name: member.name }) }}</template>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
    <v-alert v-if="note" type="info" variant="tonal" density="compact" class="mb-3" data-testid="idp-note">{{ note }}</v-alert>
    <template v-if="idp">
      <p class="text-body-2 mb-3">
        <template v-if="member.expectation">{{ t('staff.idp.forExpectation', { track: member.expectation.trackCode, level: member.expectation.expectedLevel, seq: idp.expectationSeq }) }}</template>
        <v-chip v-if="idp.stale" size="x-small" color="warning" variant="tonal" class="ms-1">{{ t('staff.idp.stale') }}</v-chip>
      </p>
      <AiDraft v-if="idp.aiText" class="mb-3" data-testid="idp-ai-text">
        <template v-if="writable" #actions>
          <v-btn size="small" variant="text" data-testid="idp-use-draft" @click="text = idp.aiText">{{ t('staff.idp.useDraft') }}</v-btn>
        </template>
        <div style="white-space: pre-wrap">{{ idp.aiText }}</div>
      </AiDraft>
      <v-textarea v-model="text" :label="t('staff.idp.text')" :readonly="!writable" rows="6" auto-grow counter="4000" data-testid="idp-text" />
      <p v-if="idp.editedBy && idp.editedAt" class="text-caption text-medium-emphasis">{{ t('staff.idp.editedBy', { name: idp.editedBy, at: dateTime(idp.editedAt) }) }}</p>
      <v-alert v-if="idp.staffComment" variant="tonal" density="compact" class="mt-3" icon="mdi-comment-text-outline" data-testid="idp-staff-comment">
        <div class="text-caption">{{ t('staff.idp.staffComment', { name: member.name }) }}</div>
        {{ idp.staffComment }}
      </v-alert>
    </template>
    <template #actions>
      <span v-if="writable && aiBlock" class="text-caption text-medium-emphasis me-auto" data-testid="idp-ai-blocked">{{ t(aiBlockKey(aiBlock)) }}</span>
      <v-btn v-else-if="writable" variant="text" prepend-icon="mdi-creation-outline" :loading="drafting" :disabled="busy" class="me-auto" data-testid="idp-ai-draft" @click="draft">{{ t('staff.idp.aiDraft') }}</v-btn>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t(writable ? 'common.cancel' : 'common.close') }}</v-btn>
      <v-btn v-if="writable" color="primary" variant="flat" :loading="busy" :disabled="!dirty" data-testid="idp-save" @click="save">{{ t('common.save') }}</v-btn>
    </template>
  </AppDialog>
</template>
