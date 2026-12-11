<script setup lang="ts">
import type { HrAiModel, HrAiState } from '@yoda/shared'
import { hrErrorKey } from '~/utils/staff'
import { parseHosts } from '~/utils/competency'

/**
 * AI ด้านบุคลากร (Yoda administrators, proposal §7.3, D7): the department switch (off: every HR AI button is hidden,
 * the module works fully by hand) and which models may read HR text. The default is self-hosted only; choosing the
 * department's draft model (which may be a cloud provider) is a deliberate act, and HR admins are told. Shows where
 * the draft model runs (its host) and the hosts besides private addresses the administrator counts as self-hosted.
 */
const { t } = useI18n()
const api = useApi()
const state = ref<HrAiState | null>(null)
const busy = ref(false)
const error = ref('')
const hostsText = ref('')
async function load() {
  try {
    state.value = await api<HrAiState>('/admin/hr-ai')
    hostsText.value = state.value.hosts.join('\n')
  } catch (e) {
    error.value = t(hrErrorKey(e))
  }
}
onMounted(load)
const hosts = computed(() => parseHosts(hostsText.value))
const hostsChanged = computed(() => !!state.value && hosts.value.join('\n') !== state.value.hosts.join('\n'))
async function save(next: { enabled: boolean; model: HrAiModel; hosts?: string[] }) {
  busy.value = true
  error.value = ''
  try {
    await api('/admin/hr-ai', { method: 'PUT', body: { hosts: state.value?.hosts ?? [], ...next } })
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
    <div class="text-body-2 mt-3" data-testid="hr-ai-draft">
      {{ t('staff.hrAi.draftAt', { model: state.draftModel ?? '–', host: state.draftHost ?? '–' }) }}
      <v-chip v-if="state.draftModel" size="x-small" :color="state.draftSelfHosted ? 'success' : 'warning'" variant="tonal" class="ml-1">
        {{ t(state.draftSelfHosted ? 'staff.hrAi.isSelfHosted' : `staff.hrAi.problem.${state.draftProblem ?? 'cloud_provider'}`) }}
      </v-chip>
    </div>
    <template v-if="state.enabled">
      <v-radio-group :model-value="state.model" class="mt-3" hide-details data-testid="hr-ai-model" @update:model-value="(v: HrAiModel | null) => v && save({ enabled: true, model: v })">
        <v-radio value="self_hosted" :label="t('staff.hrAi.selfHosted')" />
        <v-radio value="department" :label="t('staff.hrAi.department', { model: state.draftModel ?? '–' })" />
      </v-radio-group>
      <v-alert v-if="state.model === 'self_hosted' && !state.draftSelfHosted" type="warning" variant="tonal" density="compact" class="mt-3" data-testid="hr-ai-blocked">{{ t('staff.hrAi.blocked') }}</v-alert>
    </template>
    <v-textarea v-model="hostsText" :label="t('staff.hrAi.hosts')" :hint="t('staff.hrAi.hostsHint')" persistent-hint rows="2" auto-grow class="mt-4" data-testid="hr-ai-hosts" />
    <div class="d-flex justify-end mt-2">
      <v-btn v-if="hostsChanged" color="primary" variant="tonal" :loading="busy" data-testid="hr-ai-hosts-save" @click="save({ enabled: state.enabled, model: state.model, hosts })">{{ t('common.save') }}</v-btn>
    </div>
    <v-alert v-if="state.enabled" type="info" variant="tonal" density="compact" icon="mdi-shield-lock-outline" class="mt-3">{{ t('staff.hrAi.privacy') }}</v-alert>
  </v-card>
</template>
