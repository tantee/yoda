<script setup lang="ts">
import MissingFields from '~/components/MissingFields.vue'
import { AssetEnvironment, type InfraAsset, type InfraChangeView } from '@yoda/shared'
import { missingText } from '~/utils/missingFields'
import { changeErrorText } from '~/utils/infraChanges'

/**
 * บันทึกการแก้ไขฉุกเฉิน (break-glass, D12): someone changed the infrastructure directly, outside Yoda; they record what,
 * when and why afterwards, so the change history stays complete. Nothing runs.
 */
const props = defineProps<{ modelValue: boolean; projectId: string }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; recorded: [InfraChangeView] }>()
const { t, te } = useI18n()
const api = useApi()
const environment = ref<AssetEnvironment>('prod')
const chosen = ref<string[]>([])
const summary = ref('')
const reason = ref('')
const happenedAt = ref('')
const assets = ref<InfraAsset[]>([])
const busy = ref(false)
const error = ref('')

watch(() => props.modelValue, async (open) => {
  if (!open) return
  error.value = ''
  summary.value = ''
  reason.value = ''
  chosen.value = []
  const now = new Date()
  happenedAt.value = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
  assets.value = await api<InfraAsset[]>('/infra/assets', { query: { projectId: props.projectId } }).catch(() => [])
}, { immediate: true })

const envItems = computed(() => AssetEnvironment.options.map((e) => ({ value: e, title: t(`infra.env.${e}`) })))
const assetItems = computed(() => assets.value.filter((a) => a.environment === environment.value).map((a) => ({ value: a.id, title: a.name })))
const missing = computed(() => [
  ...(chosen.value.length ? [] : [t('infra.changes.dialog.assets')]),
  ...missingText(t, t('infra.changes.emergency.summary'), summary.value, 3),
  ...missingText(t, t('infra.changes.emergency.reason'), reason.value, 3),
  ...(happenedAt.value ? [] : [t('infra.changes.emergency.when')]),
])

async function save() {
  busy.value = true
  error.value = ''
  try {
    const v = await api<InfraChangeView>(`/projects/${props.projectId}/infra-changes/emergency`, {
      method: 'POST',
      body: { environment: environment.value, assetIds: chosen.value, summary: summary.value.trim(), reason: reason.value.trim(), happenedAt: new Date(happenedAt.value).toISOString() },
    })
    emit('recorded', v)
    emit('update:modelValue', false)
  } catch (e) {
    error.value = changeErrorText(t, te, e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog :model-value="modelValue" size="form" :title="t('infra.changes.emergency.title')" :busy="busy" :dirty="summary.length > 0" @update:model-value="emit('update:modelValue', $event)">
    <p class="text-body-2 text-medium-emphasis mb-4">{{ t('infra.changes.emergency.intro') }}</p>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>
    <v-select v-model="environment" :items="envItems" :label="t('infra.changes.dialog.environment')" />
    <v-autocomplete v-model="chosen" :items="assetItems" :label="t('infra.changes.dialog.assets')" multiple chips closable-chips />
    <v-textarea v-model="summary" :label="t('infra.changes.emergency.summary')" rows="2" auto-grow maxlength="1000" />
    <v-textarea v-model="reason" :label="t('infra.changes.emergency.reason')" rows="2" auto-grow maxlength="1000" />
    <v-text-field v-model="happenedAt" type="datetime-local" :label="t('infra.changes.emergency.when')" />
    <template #start><MissingFields id="infra-emergency-missing" :items="missing" /></template>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" :aria-describedby="missing.length ? 'infra-emergency-missing' : undefined" :disabled="!!missing.length" :loading="busy" data-testid="infra-emergency-save" @click="save">{{ t('infra.changes.emergency.save') }}</v-btn>
    </template>
  </AppDialog>
</template>
