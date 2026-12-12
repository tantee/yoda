<script setup lang="ts">
import HrAiCard from '~/components/staff/HrAiCard.vue'
import { HR_GRANTABLE, type CareerTrackOption, type HrGrant, type HrGrantable, type Person, type StaffModuleState, type StaffProfile } from '@yoda/shared'
import { hrErrorKey } from '~/utils/staff'

/**
 * สิทธิ์ HR (D4): who may read (hr_viewer) or manage (hr_admin) the directory. HR admins hand them out and take them
 * back, never to themselves. A Yoda administrator switches the module and sees no HR data by being administrator:
 * while no HR admin exists they may name the first one (themselves included), after that nothing (the server
 * decides; this only shows what it allows). The last HR admin cannot be taken away. Every change is in the access
 * history and told to the HR admins.
 */
const props = defineProps<{ yodaAdmin: boolean; hrAdmin: boolean; hrReader: boolean; meId: string }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const api = useApi()
const { dateTime } = useDateFormat()

const grants = ref<HrGrant[]>([])
const groups = ref<string[]>([])
const candidates = ref<{ value: string; title: string }[]>([])
const state = ref<StaffModuleState | null>(null)
const moduleOn = computed(() => state.value?.enabled ?? null)
const loaded = ref(false)
const loadFailure = ref<unknown>(null)
/** A Yoda administrator naming the first HR admin (no HR admin exists yet). */
const bootstrap = computed(() => props.yodaAdmin && !props.hrAdmin && state.value?.hrAdminExists === false)

async function load() {
  loadFailure.value = null
  try {
    if (props.yodaAdmin) state.value = await api<StaffModuleState>('/admin/staff-module')
    // The grant list is HR data: HR readers only (its read is in the access history).
    grants.value = props.hrReader ? await api<HrGrant[]>('/hr/grants') : []
    if (props.hrAdmin) {
      // Committee grants are scoped to a career-track group (phase 5).
      groups.value = [...new Set((await api<CareerTrackOption[]>('/hr/planning/tracks').catch(() => [] as CareerTrackOption[])).map(x => x.groupCode).filter(Boolean))].sort()
      const list = await api<StaffProfile[]>('/hr/staff')
      candidates.value = list.filter(p => p.personId && p.personId !== props.meId && p.employment === 'active').map(p => ({ value: p.personId!, title: `${p.name} · ${p.employeeId}` }))
    } else if (bootstrap.value) {
      // Staff accounts: a Yoda administrator reads the account list, not the HR directory.
      const people = await api<Person[]>('/people')
      candidates.value = people.filter(p => p.isStaff).map(p => ({ value: p.id, title: `${p.displayName} · ${p.username}` }))
    } else candidates.value = []
    loaded.value = true
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(load)
// Naming yourself the first HR admin changes what this card shows.
watch(() => [props.hrAdmin, props.hrReader], () => { void load() })

const busy = ref(false)
const error = ref('')
async function run(fn: () => Promise<void>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    await load()
    emit('changed')
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}

const switchOpen = ref(false)
const toggleModule = () => run(async () => {
  await api('/admin/staff-module', { method: 'PUT', body: { enabled: !moduleOn.value } })
  switchOpen.value = false
})

const draft = reactive({ personId: null as string | null, grant: 'hr_viewer' as HrGrantable, scope: null as string | null, reason: '' })
const grantItems = computed(() => (bootstrap.value ? (['hr_admin'] as const) : HR_GRANTABLE).map(g => ({ value: g, title: t(`staff.grant.${g}`) })))
const add = () => run(async () => {
  const grant = bootstrap.value ? 'hr_admin' : draft.grant
  await api('/hr/grants', { method: 'POST', body: { personId: draft.personId, grant, scope: grant === 'committee' ? draft.scope : null, reason: draft.reason.trim() } })
  draft.personId = null
  draft.scope = null
  draft.reason = ''
})
const revoking = ref<HrGrant | null>(null)
const revoke = () => run(async () => {
  await api(`/hr/grants/${revoking.value!.id}`, { method: 'DELETE' })
  revoking.value = null
})
const canGrant = computed(() => props.hrAdmin || bootstrap.value)
</script>

<template>
  <div>
    <v-card v-if="yodaAdmin && moduleOn !== null" class="pa-4 mb-4 d-flex align-center ga-4 flex-wrap" data-testid="staff-module">
      <v-icon icon="mdi-badge-account-horizontal-outline" size="28" color="primary" aria-hidden="true" />
      <div class="flex-grow-1" style="min-width: 240px">
        <div class="font-weight-medium">{{ t('staff.module.title') }} <v-chip size="x-small" variant="tonal" :color="moduleOn ? 'success' : undefined" class="ml-1" data-testid="staff-module-state">{{ t(moduleOn ? 'staff.module.on' : 'staff.module.off') }}</v-chip></div>
        <div class="text-body-2 text-medium-emphasis">{{ t('staff.module.hint') }}</div>
      </div>
      <v-btn :color="moduleOn ? undefined : 'primary'" :variant="moduleOn ? 'outlined' : 'flat'" data-testid="staff-module-toggle" @click="switchOpen = true">{{ t(moduleOn ? 'staff.module.turnOff' : 'staff.module.turnOn') }}</v-btn>
    </v-card>
    <HrAiCard v-if="yodaAdmin && moduleOn" />
    <v-alert v-if="state?.keycloakWarnings.includes('unmanaged_attributes_editable')" type="warning" variant="tonal" density="compact" class="mb-4" data-testid="staff-keycloak-warning">{{ t('staff.grants.keycloakWarn') }}</v-alert>
    <v-alert v-if="bootstrap" type="info" variant="tonal" class="mb-4" data-testid="staff-bootstrap">
      <div class="font-weight-medium">{{ t('staff.grants.bootstrapTitle') }}</div>
      <div class="text-body-2">{{ t('staff.grants.bootstrapText') }}</div>
    </v-alert>
    <v-alert v-else-if="yodaAdmin && !hrAdmin" type="info" variant="tonal" density="compact" class="mb-4" data-testid="staff-admin-note">{{ t('staff.grants.adminNote') }} {{ t('staff.grants.managedByHr') }}</v-alert>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>

    <ErrorState v-if="loadFailure" :error="loadFailure" @retry="load" />
    <v-card v-else-if="!loaded"><SkeletonList :rows="3" quiet /></v-card>
    <template v-else>
      <v-card v-if="canGrant" class="pa-4 mb-4" data-testid="grant-add">
        <div class="grant-form">
          <v-autocomplete v-model="draft.personId" :items="candidates" :label="t('staff.grants.person')" hide-details data-testid="grant-person" />
          <v-select v-model="draft.grant" :items="grantItems" :label="t('staff.grants.grant')" hide-details data-testid="grant-kind" />
          <v-select v-if="draft.grant === 'committee' && !bootstrap" v-model="draft.scope" :items="groups" :label="t('staff.grants.scope')" hide-details data-testid="grant-scope" />
          <v-text-field v-model="draft.reason" :label="t('staff.edit.reason')" hide-details data-testid="grant-reason" />
          <v-btn color="primary" variant="flat" :loading="busy" :disabled="!draft.personId || (draft.grant === 'committee' && !bootstrap && !draft.scope)" data-testid="grant-save" @click="add">{{ t('staff.grants.add') }}</v-btn>
        </div>
        <p class="text-caption text-medium-emphasis mt-2 mb-0">{{ t('staff.grants.hint') }}<template v-if="hrAdmin"> · {{ t('staff.grants.notSelf') }}</template></p>
      </v-card>
      <template v-if="hrReader">
        <EmptyState v-if="!grants.length" icon="mdi-shield-account-outline" :title="t('staff.grants.empty')" :text="t('staff.grants.emptyText')" data-testid="grants-empty" />
        <v-card v-else data-testid="grants-list">
          <v-table>
            <thead><tr><th>{{ t('staff.field.name') }}</th><th>{{ t('staff.grants.grant') }}</th><th>{{ t('staff.grants.by') }}</th><th><span class="d-sr-only">{{ t('people.actions') }}</span></th></tr></thead>
            <tbody>
              <tr v-for="g in grants" :key="g.id" data-testid="grant-row">
                <td class="font-weight-medium">{{ g.personName }}</td>
                <td><v-chip size="x-small" variant="tonal" color="secondary">{{ t(`staff.grant.${g.grant}`) }}<template v-if="g.scope"> · {{ g.scope }}</template></v-chip></td>
                <td class="text-caption">{{ g.grantedBy ?? '–' }} · {{ dateTime(g.grantedAt) }}</td>
                <td class="text-right"><v-btn v-if="hrAdmin" size="small" variant="text" color="error" :aria-label="t('staff.grants.revokeNamed', { name: g.personName })" data-testid="grant-revoke" @click="revoking = g">{{ t('staff.grants.revoke') }}</v-btn></td>
              </tr>
            </tbody>
          </v-table>
        </v-card>
      </template>
    </template>

    <ConfirmDialog
      :model-value="!!revoking"
      :title="t('staff.grants.revokeTitle')"
      :text="revoking ? t('staff.grants.revokeText', { name: revoking.personName, grant: t(`staff.grant.${revoking.grant}`) }) : ''"
      :confirm-label="t('staff.grants.revoke')"
      destructive
      :busy="busy"
      :error="error"
      confirm-testid="grant-revoke-ok"
      @update:model-value="(v: boolean) => { if (!v) revoking = null }"
      @confirm="revoke"
    />
    <ConfirmDialog
      v-model="switchOpen"
      :title="t(moduleOn ? 'staff.module.turnOff' : 'staff.module.turnOn')"
      :text="t(moduleOn ? 'staff.module.offText' : 'staff.module.onText')"
      :confirm-label="t(moduleOn ? 'staff.module.turnOff' : 'staff.module.turnOn')"
      :destructive="!!moduleOn"
      :busy="busy"
      :error="error"
      confirm-testid="staff-module-ok"
      @confirm="toggleModule"
    />
  </div>
</template>

<style scoped>
.grant-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)) auto; gap: 12px; align-items: center; }
@media (max-width: 800px) { .grant-form { grid-template-columns: 1fr; } }
</style>
