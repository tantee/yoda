<script setup lang="ts">
import type { EvidenceItem, EvidenceOwnerRole } from '@yoda/shared'
import { UploadError } from '~/composables/useUpload'
import { EVIDENCE_ACCEPT } from '~/utils/portfolio'
import { hrErrorKey } from '~/utils/staff'
import { bangkokToday } from '~/utils/status'

/**
 * แฟ้มผลงาน (phase 4, §6.4): add a file as evidence, or change an item's details. The file is kept apart from project
 * files (only I, my supervisor today and HR readers open it); "do not send to AI" keeps this file away from the AI
 * whatever else is set. An item's file cannot be replaced: remove it and add the new one.
 */
const open = defineModel<boolean>({ required: true })
const props = defineProps<{ portfolioId: string; item: EvidenceItem | null }>()
const emit = defineEmits<{ saved: [EvidenceItem] }>()
const { t } = useI18n()
const api = useApi()
const { sendEvidence } = useUpload()

const ROLES: EvidenceOwnerRole[] = ['lead', 'member', 'reviewer', 'other']
const roles = computed(() => ROLES.map((r) => ({ value: r, title: t(`staff.portfolio.role.${r}`) })))
const form = reactive({ title: '', workDate: '', ownerRole: 'member' as EvidenceOwnerRole, explanation: '', staleAfter: '', noAi: false })
const file = ref<File | null>(null)
const busy = ref(false)
const error = ref('')
watch(open, (v) => {
  if (!v) return
  const i = props.item
  Object.assign(form, {
    title: i?.title ?? '',
    workDate: i?.workDate ?? bangkokToday(),
    ownerRole: i?.ownerRole ?? 'member',
    explanation: i?.explanation ?? '',
    staleAfter: i?.staleAfter ?? '',
    noAi: i?.noAi ?? false,
  })
  file.value = null
  error.value = ''
}, { immediate: true })

const valid = computed(() => form.title.trim().length > 0 && !!form.workDate && (!!props.item || !!file.value))

async function save() {
  busy.value = true
  error.value = ''
  try {
    const i = props.item
    const saved = i
      ? await api<EvidenceItem>(`/hr/evidence/${i.id}`, {
          method: 'PATCH',
          body: { version: i.version, title: form.title.trim(), workDate: form.workDate, ownerRole: form.ownerRole, explanation: form.explanation, staleAfter: form.staleAfter || null, noAi: form.noAi },
        })
      : await sendEvidence(props.portfolioId, file.value!, {
          title: form.title.trim(),
          workDate: form.workDate,
          ownerRole: form.ownerRole,
          explanation: form.explanation,
          staleAfter: form.staleAfter,
          noAi: form.noAi ? 'true' : 'false',
        })
    emit('saved', saved)
    open.value = false
  } catch (e) {
    error.value = t(e instanceof UploadError ? e.key : hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" :busy="busy" data-testid="evidence-dialog">
    <template #title>{{ item ? t('staff.portfolio.editEvidence') : t('staff.portfolio.addFile') }}</template>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
    <v-file-input v-if="!item" v-model="file" :accept="EVIDENCE_ACCEPT" :label="t('staff.portfolio.file')" :hint="t('staff.portfolio.fileHint')" persistent-hint prepend-icon="" prepend-inner-icon="mdi-paperclip" class="mb-2" data-testid="evidence-file" />
    <v-text-field v-model="form.title" :label="t('staff.portfolio.evidenceTitle')" counter="200" maxlength="200" data-testid="evidence-title" />
    <div class="d-flex ga-3">
      <v-text-field v-model="form.workDate" type="date" :label="t('staff.portfolio.workDate')" />
      <v-select v-model="form.ownerRole" :items="roles" :label="t('staff.portfolio.ownerRole')" />
    </div>
    <v-textarea v-model="form.explanation" :label="t('staff.portfolio.explanation')" :hint="t('staff.portfolio.explanationHint')" persistent-hint rows="2" auto-grow counter="2000" />
    <v-text-field v-model="form.staleAfter" type="date" clearable :label="t('staff.portfolio.staleAfter')" :hint="t('staff.portfolio.staleAfterHint')" persistent-hint class="mt-2" />
    <v-checkbox v-model="form.noAi" :label="t('staff.portfolio.fileNoAi')" density="compact" hide-details data-testid="evidence-no-ai" />
    <template #actions>
      <v-btn variant="text" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!valid" data-testid="evidence-save" @click="save">{{ t('common.save') }}</v-btn>
    </template>
  </AppDialog>
</template>
