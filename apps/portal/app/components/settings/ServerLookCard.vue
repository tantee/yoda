<script setup lang="ts">
import { digitsOnlyForm, type LookMode, type LookSettings } from '@yoda/shared'
import { computed, nextTick, ref, useApi, useI18n, useRoute } from '#imports'
import { errorKey } from '~/utils/errors'
import ErrorState from '../ErrorState.vue'
import SkeletonList from '../SkeletonList.vue'

/**
 * Letting the AI look at servers (1.127.0): off, Yoda's own readers, or also commands the AI writes. Off by default; the
 * infra runner has a switch of its own. More than before needs a recent sign-in (core's answer: `reauth`); less never waits.
 */
const emit = defineEmits<{ saved: []; reauth: [] }>()
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const saved = ref<LookSettings | null>(null)
const mode = ref<LookMode>('off')
/** 1.128.0: may the AI also write a plan after a look. */
const propose = ref(false)
const patientNumber = ref('')
/** The admin says there is no such number: with an empty form that must be said, not forgotten. */
const noNumber = ref(false)
const failure = ref<unknown>(null)
const card = ref<{ $el?: HTMLElement } | null>(null)
const busy = ref(false)
const error = ref('')
const done = ref(false)
const MODES: LookMode[] = ['off', 'readers', 'commands']

function take(s: LookSettings) {
  saved.value = s
  mode.value = s.mode
  propose.value = s.propose
  patientNumber.value = s.patientNumber
  noNumber.value = s.mode !== 'off' && !s.patientNumber
}
async function load() {
  try {
    take(await api<LookSettings>('/infra/looks/settings'))
    failure.value = null
    if (route.hash === '#server-look') void nextTick(() => card.value?.$el?.scrollIntoView?.({ block: 'center' }))
  } catch (e) {
    failure.value = e
  }
}
void load()
const badNumber = computed(() => {
  const v = patientNumber.value.trim()
  return !!v && ((v.match(/#/g)?.length ?? 0) < 4 || !/^[#A-Za-z0-9ก-๙ /:._-]+$/.test(v))
})
const asksNumber = computed(() => mode.value !== 'off' && !patientNumber.value.trim())
const changed = computed(() => !!saved.value && (saved.value.mode !== mode.value || saved.value.propose !== propose.value || saved.value.patientNumber !== patientNumber.value.trim()))
async function save() {
  busy.value = true
  error.value = ''
  done.value = false
  try {
    take(await api<LookSettings>('/infra/looks/settings', { method: 'PUT', body: { mode: mode.value, propose: propose.value, patientNumber: patientNumber.value.trim(), noPatientNumber: asksNumber.value && noNumber.value } }))
    done.value = true
    emit('saved')
  } catch (e) {
    if ((e as { data?: { error?: string } }).data?.error === 'reauth_required') emit('reauth')
    else error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <v-card id="server-look" ref="card" class="mt-4" data-testid="server-look-card">
    <div class="card-head">
      <h2>{{ t('settings.serverLook.title') }}</h2>
      <v-chip v-if="saved" size="small" variant="tonal" :color="saved.mode === 'off' ? 'default' : 'warning'" data-testid="server-look-state">{{ t(`settings.serverLook.state.${saved.mode}`) }}</v-chip>
    </div>
    <ErrorState v-if="failure && !saved" :error="failure" @retry="load" />
    <SkeletonList v-else-if="!saved" :rows="3" quiet />
    <div v-else class="card-body text-body-2">
      <p class="mb-2">{{ t('settings.serverLook.what') }}</p>
      <v-alert type="warning" variant="tonal" density="compact" class="mb-3">{{ t('settings.serverLook.goesOut') }}</v-alert>
      <v-radio-group v-model="mode" hide-details class="mb-3" :aria-label="t('settings.serverLook.title')">
        <v-radio v-for="m in MODES" :key="m" :value="m" class="mb-2" :data-testid="`server-look-mode-${m}`">
          <template #label><span><span class="font-weight-medium">{{ t(`settings.serverLook.state.${m}`) }}</span><br><span class="text-medium-emphasis">{{ t(`settings.serverLook.about.${m}`) }}</span></span></template>
        </v-radio>
      </v-radio-group>
      <v-checkbox v-model="propose" density="compact" hide-details :label="t('settings.serverLook.propose')" data-testid="server-look-propose" />
      <p class="text-medium-emphasis propose-about mb-3">{{ t('settings.serverLook.proposeAbout') }}<template v-if="mode === 'off'"> {{ t('settings.serverLook.proposeOff') }}</template></p>
      <v-text-field v-model="patientNumber" :label="t('settings.serverLook.patientNumber')" :hint="t('settings.serverLook.patientNumberHint')" persistent-hint :error-messages="badNumber ? [t('settings.serverLook.patientNumberBad')] : []" maxlength="40" spellcheck="false" autocapitalize="off" class="mb-3 number" data-testid="server-look-patient-number" />
      <v-alert v-if="!badNumber && digitsOnlyForm(patientNumber)" type="info" variant="tonal" density="compact" class="mb-3" data-testid="server-look-digits-only">{{ t('settings.serverLook.digitsOnly') }}</v-alert>
      <v-checkbox v-if="asksNumber" v-model="noNumber" density="compact" hide-details :label="t('settings.serverLook.noPatientNumber')" class="mb-3" data-testid="server-look-no-number" />
      <p class="text-medium-emphasis">{{ t('settings.serverLook.runner') }}</p>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
      <div class="d-flex align-center ga-3">
        <v-btn color="primary" :disabled="!changed || badNumber || (asksNumber && !noNumber)" :loading="busy" data-testid="server-look-save" @click="save">{{ t('common.save') }}</v-btn>
        <span v-if="done && !changed" role="status" class="text-medium-emphasis">{{ t('settings.serverLook.saved') }}</span>
      </div>
    </div>
  </v-card>
</template>

<style scoped>
.number { max-width: 420px; }
.propose-about { padding-inline-start: 40px; }
</style>
