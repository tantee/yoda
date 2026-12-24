<script setup lang="ts">
import MissingFields from '~/components/MissingFields.vue'
import { missingText } from '~/utils/missingFields'
import {
  AccountType,
  RunnerKind,
  type InfraSite,
  RunnerMode,
  WorkingHours,
  type Person,
  type RunnerCreate,
  type RunnerCreated,
  type RunnerPairing,
} from '@yoda/shared'
import { DEFAULT_CAPABILITIES, runnerUsesAi } from '~/utils/runners'

/**
 * Add a runner. Staff register their own dev machine; admins also pick the kind and the staff owner.
 * By default the machine pairs with a one-time code (`yoda-runner pair`), so no token is shown at all; with
 * "show the token instead" the dialog shows it once, and drops it when it closes.
 */
const props = defineProps<{ modelValue: boolean; isAdmin: boolean; meId: string }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; created: [] }>()

const { t } = useI18n()
const api = useApi()

const name = ref('')
const kind = ref<RunnerCreate['kind']>('dev-machine')
const ownerId = ref<string | null>(null)
const accountType = ref<RunnerCreate['accountType']>('api-key')
const capabilities = ref<RunnerCreate['capabilities']>([...DEFAULT_CAPABILITIES])
const mode = ref<RunnerCreate['mode']>('on-demand')
const maxConcurrent = ref(1)
const limitHours = ref(false)
const days = ref<number[]>([1, 2, 3, 4, 5])
const start = ref('09:00')
const end = ref('17:00')
const staff = ref<Person[]>([])
const error = ref('')
const busy = ref(false)
const token = ref<string | null>(null)
const pairing = ref<RunnerPairing | null>(null)
const showToken = ref(false)
/** 1.114.0 (admins): the same code may also register an infra runner (E3), and names the site its key joins (E2). */
const pairingInfra = ref(false)
/** Whether that infra runner may run approved changes (`infra-apply`): the code's ceiling, off unless the admin asks. */
const pairingInfraApply = ref(false)
const pairingSiteId = ref<string | null>(null)
const sites = ref<InfraSite[]>([])
const pairsInfra = computed(() => props.isAdmin && !showToken.value && (kind.value === 'infra' || pairingInfra.value))
const siteItems = computed(() => [{ title: t('runners.dialog.pairSiteNew'), value: null }, ...sites.value.map((s) => ({ title: s.name, value: s.id }))])
watch(pairsInfra, (on) => {
  if (on && !sites.value.length) api<InfraSite[]>('/infra/sites').then((list) => { sites.value = list }).catch(() => { sites.value = [] })
})

const opts = <T extends string>(values: readonly T[], prefix: string) => values.map(v => ({ value: v, title: t(`${prefix}.${v}`) }))
const kindItems = computed(() => opts(RunnerKind.options, 'runners.kind'))
/** Whether this runner runs an AI coding agent: an infra runner does not, so it gets no account type (1.116.3). */
const usesAi = computed(() => runnerUsesAi(props.isAdmin ? kind.value : 'dev-machine'))
const accountItems = computed(() => opts(AccountType.options, 'runners.accountType'))
// An infra runner collects infrastructure facts only (infra assets §6.5); other runners never get that capability.
// With `infra-apply` (phase C) it also runs approved infra changes on test-like environments.
// With `infra-ssh` (1.101.0) it runs server operations over SSH for its site.
const infraCap = (c: string) => c === 'infra' || c === 'infra-apply' || c === 'infra-ssh'
watch(kind, (k) => {
  if (k === 'infra') {
    capabilities.value = ['infra']
    mode.value = 'unattended'
  } else if (capabilities.value.some(infraCap)) capabilities.value = [...DEFAULT_CAPABILITIES]
})
const modeItems = computed(() => opts(RunnerMode.options, 'runners.mode'))
const ownerItems = computed(() => staff.value.filter(p => p.isStaff).map(p => ({ title: p.displayName, subtitle: p.username, value: p.id })))

const hours = computed(() => (limitHours.value ? WorkingHours.safeParse({ days: [...days.value].sort(), start: start.value, end: end.value }) : null))
/** Working hours that are not valid say so under them. */
const missing = computed(() => [...missingText(t, t('runners.dialog.name'), name.value), ...(capabilities.value.length ? [] : [t('runners.col.capabilities')])])
const canSubmit = computed(() => !missing.value.length && (!hours.value || hours.value.success))

watch(() => props.modelValue, (open) => {
  if (!open) {
    token.value = null // shown once: never kept after the dialog closes
    pairing.value = null
    return
  }
  showToken.value = false
  pairing.value = null
  pairingInfra.value = false
  pairingInfraApply.value = false
  pairingSiteId.value = null
  name.value = ''
  kind.value = 'dev-machine'
  ownerId.value = props.meId
  accountType.value = 'api-key'
  capabilities.value = [...DEFAULT_CAPABILITIES]
  mode.value = 'on-demand'
  maxConcurrent.value = 1
  limitHours.value = false
  days.value = [1, 2, 3, 4, 5]
  start.value = '09:00'
  end.value = '17:00'
  error.value = ''
  token.value = null
  if (props.isAdmin && !staff.value.length) {
    api<Person[]>('/people').then((list) => { staff.value = list }).catch(() => { staff.value = [] })
  }
})

async function submit() {
  if (!canSubmit.value) return
  error.value = ''
  busy.value = true
  try {
    const body: RunnerCreate = {
      name: name.value.trim(),
      kind: props.isAdmin ? kind.value : 'dev-machine',
      // An infra runner runs no AI: no account type (1.116.3; core refuses one).
      ...(usesAi.value ? { accountType: accountType.value } : {}),
      capabilities: capabilities.value,
      mode: mode.value,
      maxConcurrent: maxConcurrent.value,
      workingHours: hours.value?.success ? hours.value.data : null,
    }
    if (props.isAdmin && ownerId.value) body.ownerId = ownerId.value
    if (!showToken.value) {
      body.pairing = true
      if (props.isAdmin && kind.value !== 'infra' && pairingInfra.value) {
        body.pairingInfra = true
        if (pairingInfraApply.value) body.pairingInfraApply = true
      }
      if (pairsInfra.value && pairingSiteId.value) body.pairingSiteId = pairingSiteId.value
    }
    const created = await api<RunnerCreated>('/runners', { method: 'POST', body })
    token.value = created.token ?? null
    pairing.value = created.pairing ?? null
    emit('created')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

const close = () => emit('update:modelValue', false)
const done = computed(() => !!token.value || !!pairing.value)
const dirty = computed(() => !done.value && !!name.value.trim())
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    :title="token ? t('runners.tokenTitle') : pairing ? t('runners.pairing.title') : t('runners.dialog.title')"
    :busy="busy"
    :dirty="dirty"
    :persistent="done"
    scrollable
    data-testid="runner-dialog"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <RunnerTokenOnce v-if="token" :token="token" />
    <RunnerPairingCode v-else-if="pairing" :code="pairing.code" :expires-at="pairing.expiresAt" :infra="pairing.infra ? 'also' : kind === 'infra' ? 'only' : undefined" />
    <div v-else class="runner-form">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" data-testid="runner-create-error">{{ error }}</v-alert>
      <v-text-field v-model="name" :label="t('runners.dialog.nameRequired')" :hint="t('runners.dialog.nameHint')" persistent-hint maxlength="80" autofocus data-testid="runner-name" />
      <template v-if="isAdmin">
        <v-select v-model="kind" :items="kindItems" :label="t('runners.col.kind')" data-testid="runner-kind" />
        <v-autocomplete v-model="ownerId" :items="ownerItems" :label="t('runners.dialog.owner')" data-testid="runner-owner" />
      </template>
      <v-select v-if="usesAi" v-model="accountType" :items="accountItems" :label="t('runners.col.accountType')" data-testid="runner-account" />
      <v-alert v-if="usesAi && accountType === 'personal-subscription'" type="info" variant="tonal" density="compact" data-testid="runner-personal-hint">
        {{ t('runners.dialog.personalHint') }}
      </v-alert>
      <RunnerCapabilityPicker v-model="capabilities" :kind="isAdmin ? kind : 'dev-machine'" />
      <div class="runner-form__pair">
        <v-select v-model="mode" :items="modeItems" :label="t('runners.col.mode')" data-testid="runner-mode" />
        <v-select v-model="maxConcurrent" :items="[1, 2, 3, 4]" :label="t('runners.dialog.maxConcurrent')" data-testid="runner-max" />
      </div>
      <v-switch v-model="limitHours" :label="t('runners.dialog.limitHours')" color="primary" hide-details inset density="compact" data-testid="runner-limit-hours" />
      <fieldset v-if="limitHours" class="runner-form__hours">
        <legend class="text-body-2 font-weight-medium">{{ t('runners.dialog.days') }}</legend>
        <v-chip-group v-model="days" multiple column selected-class="text-primary" data-testid="runner-days">
          <v-chip v-for="d in [1, 2, 3, 4, 5, 6, 0]" :key="d" :value="d" filter size="small" variant="outlined">{{ t(`runners.days.${d}`) }}</v-chip>
        </v-chip-group>
        <div class="runner-form__pair mt-2">
          <v-text-field v-model="start" type="time" :label="t('runners.dialog.start')" data-testid="runner-start" />
          <v-text-field v-model="end" type="time" :label="t('runners.dialog.end')" data-testid="runner-end" />
        </div>
        <div class="text-caption text-medium-emphasis mt-1">{{ t('runners.dialog.hoursHint') }}</div>
        <div v-if="hours && !hours.success" class="text-caption text-error d-flex align-center ga-1" data-testid="runner-hours-error">
          <v-icon icon="mdi-alert-circle-outline" size="14" aria-hidden="true" />{{ t('runners.dialog.invalidHours') }}
        </div>
      </fieldset>
      <template v-if="isAdmin && !showToken">
        <template v-if="kind !== 'infra'">
          <v-switch v-model="pairingInfra" :label="t('runners.dialog.pairInfra')" color="primary" hide-details inset density="compact" data-testid="runner-pair-infra" />
          <div class="text-caption text-medium-emphasis">{{ t('runners.dialog.pairInfraHint') }}</div>
          <template v-if="pairingInfra">
            <v-switch v-model="pairingInfraApply" :label="t('runners.dialog.pairInfraApply')" color="primary" hide-details inset density="compact" data-testid="runner-pair-infra-apply" />
            <div class="text-caption text-medium-emphasis">{{ t('runners.dialog.pairInfraApplyHint') }}</div>
          </template>
        </template>
        <v-select v-if="pairsInfra" v-model="pairingSiteId" :items="siteItems" :label="t('runners.dialog.pairSite')" :hint="t('runners.dialog.pairSiteHint')" persistent-hint data-testid="runner-pair-site" />
      </template>
      <v-switch v-model="showToken" :label="t('runners.dialog.showToken')" color="primary" hide-details inset density="compact" data-testid="runner-show-token" />
      <div class="text-caption text-medium-emphasis">{{ showToken ? t('runners.dialog.showTokenHint') : t('runners.dialog.pairHint') }}</div>
    </div>
    <template #start><MissingFields v-if="!done" id="runner-create-missing" :items="missing" /></template>
    <template #actions>
      <template v-if="token">
        <v-btn color="primary" variant="flat" prepend-icon="mdi-check" data-testid="runner-token-done" @click="close">{{ t('runners.tokenDone') }}</v-btn>
      </template>
      <template v-else-if="pairing">
        <v-btn color="primary" variant="flat" prepend-icon="mdi-check" data-testid="runner-pairing-done" @click="close">{{ t('runners.done') }}</v-btn>
      </template>
      <template v-else>
        <v-btn variant="text" :disabled="busy" @click="close">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :aria-describedby="missing.length ? 'runner-create-missing' : undefined" :disabled="!canSubmit" :loading="busy" data-testid="runner-create-submit" @click="submit">{{ t('runners.create') }}</v-btn>
      </template>
    </template>
  </AppDialog>
</template>

<style scoped>
.runner-form { display: flex; flex-direction: column; gap: 16px; }
.runner-form__pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
@media (max-width: 599px) { .runner-form__pair { grid-template-columns: minmax(0, 1fr); } }
.runner-form__hours { border: 0; padding: 0; margin: 0; }
</style>
