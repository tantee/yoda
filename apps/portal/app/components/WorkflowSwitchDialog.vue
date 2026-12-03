<script setup lang="ts">
import type { LocalizedText, WorkflowSwitchResult } from '@yoda/shared'
import { errorParams } from '~/utils/errors'
import { localized } from '~/utils/localized'

/**
 * Move a work item to another workflow (workflow library D9). A PM or admin switches it at once; a project member,
 * or the requester (`asRequester`), asks: a proposal the PMs decide.
 */
const props = defineProps<{
  modelValue: boolean
  workItemId: string
  /** Staff only: the item's project, whose workflows are listed. */
  projectId?: string
  /** The item's workflow (staff); the requester's list marks it itself. */
  currentKey?: string
  /** True when the PM/admin switches at once; false when this sends a request. */
  direct: boolean
  asRequester?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; done: [WorkflowSwitchResult] }>()

const { t, locale } = useI18n()
const api = useApi()

type Option = { key: string; name: LocalizedText; description?: LocalizedText | null; current?: boolean }
const options = ref<Option[]>([])
const templateKey = ref<string | null>(null)
const reason = ref('')
const busy = ref(false)
const error = ref('')

const items = computed(() => options.value
  .filter(o => !o.current && o.key !== props.currentKey)
  .map(o => ({ value: o.key, title: localized(o.name, locale.value), subtitle: o.description ? localized(o.description, locale.value) : undefined })))
const canSubmit = computed(() => !!templateKey.value && !!reason.value.trim())

watch(() => props.modelValue, async (open) => {
  if (!open) return
  templateKey.value = null
  reason.value = ''
  error.value = ''
  try {
    options.value = props.asRequester
      ? await api<Option[]>(`/me/requests/${props.workItemId}/workflows`)
      : await api<Option[]>(`/projects/${props.projectId}/workflow-templates`)
  } catch (e) {
    options.value = []
    error.value = t(errorKey(e))
  }
})

async function submit() {
  if (!canSubmit.value) return
  busy.value = true
  error.value = ''
  try {
    const url = props.asRequester ? `/me/requests/${props.workItemId}/switch-workflow` : `/work-items/${props.workItemId}/switch-workflow`
    const result = await api<WorkflowSwitchResult>(url, { method: 'POST', body: { templateKey: templateKey.value, reason: reason.value.trim() } })
    emit('update:modelValue', false)
    emit('done', result)
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    :title="t('workflow.switchTitle')"
    :busy="busy"
    :dirty="!!reason.trim()"
    data-testid="switch-workflow-dialog"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="text-body-2 mb-4">{{ t('workflow.switchHint') }} <template v-if="!direct">{{ t('workflow.askHint') }}</template></p>
    <v-select v-model="templateKey" :items="items" item-props :label="t('workflow.to')" autofocus data-testid="switch-workflow-select" />
    <v-textarea v-model="reason" :label="t('workflow.reason')" rows="2" auto-grow maxlength="2000" data-testid="switch-workflow-reason" />
    <v-alert v-if="error" type="error" variant="tonal" density="compact" data-testid="switch-workflow-error">{{ error }}</v-alert>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :disabled="!canSubmit" :loading="busy" data-testid="switch-workflow-confirm" @click="submit">
        {{ direct ? t('workflow.switchTitle') : t('common.send') }}
      </v-btn>
    </template>
  </AppDialog>
</template>
