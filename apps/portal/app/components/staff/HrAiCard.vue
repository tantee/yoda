<script setup lang="ts">
import type { HrAiModel, HrAiState } from '@yoda/shared'
import { hrErrorKey } from '~/utils/staff'

/**
 * AI ด้านบุคลากร (Yoda administrators, proposal §7.3, D7): the department switch (off: every HR AI button is hidden,
 * the module works fully by hand) and which models may read HR text. The default is self-hosted only; choosing the
 * department's draft model (which may be a cloud provider) is a deliberate act, and HR admins are told.
 */
const { t } = useI18n()
const api = useApi()
const state = ref<HrAiState | null>(null)
const busy = ref(false)
const error = ref('')
async function load() {
  try {
    state.value = await api<HrAiState>('/admin/hr-ai')
  } catch (e) {
    error.value = t(hrErrorKey(e))
  }
}
onMounted(load)
async function save(next: { enabled: boolean; model: HrAiModel }) {
  busy.value = true
  error.value = ''
  try {
    await api('/admin/hr-ai', { method: 'PUT', body: next })
    await load()
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <v-card v-if="state" class="pa-4 mb-4" data-testid="hr-ai">
    <div class="d-flex align-center ga-4 flex-wrap">
      <v-icon icon="mdi-creation-outline" size="28" color="secondary" aria-hidden="true" />
      <div class="flex-grow-1" style="min-width: 240px">
        <div class="font-weight-medium">{{ t('staff.hrAi.title') }}</div>
        <div class="text-body-2 text-medium-emphasis">{{ t('staff.hrAi.hint') }}</div>
      </div>
      <v-switch :model-value="state.enabled" :loading="busy" color="primary" hide-details :label="t(state.enabled ? 'staff.module.on' : 'staff.module.off')" data-testid="hr-ai-toggle" @update:model-value="(v: boolean | null) => save({ enabled: !!v, model: state!.model })" />
    </div>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3">{{ error }}</v-alert>
    <template v-if="state.enabled">
      <v-radio-group :model-value="state.model" class="mt-3" hide-details data-testid="hr-ai-model" @update:model-value="(v: HrAiModel | null) => v && save({ enabled: true, model: v })">
        <v-radio value="self_hosted" :label="t('staff.hrAi.selfHosted')" />
        <v-radio value="department" :label="t('staff.hrAi.department', { model: state.draftModel ?? '–' })" />
      </v-radio-group>
      <v-alert v-if="state.model === 'self_hosted' && !state.draftSelfHosted" type="warning" variant="tonal" density="compact" class="mt-3" data-testid="hr-ai-blocked">{{ t('staff.hrAi.blocked') }}</v-alert>
      <v-alert type="info" variant="tonal" density="compact" icon="mdi-shield-lock-outline" class="mt-3">{{ t('staff.hrAi.privacy') }}</v-alert>
    </template>
  </v-card>
</template>
