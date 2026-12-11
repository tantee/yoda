<script setup lang="ts">
import type { Employment, OrgUnit, ReportingLine, StaffDetail, StaffInput, StaffPatch, StaffProfile } from '@yoda/shared'
import { hrErrorKey } from '~/utils/staff'
import { bangkokToday } from '~/utils/status'
import StaffLines from '~/components/staff/StaffLines.vue'

/**
 * One staff record in the directory (Admin → บุคลากร). An HR admin edits it: the record (with a reason, kept in
 * the access history), the direct supervisor from a date, and revokes a line entered by mistake. An HR viewer reads
 * it. `staffId` null creates a record; `enrol` prefills it for a signed-in person (D18).
 */
const props = defineProps<{
  staffId: string | null
  enrol?: { personId: string; name: string } | null
  units: OrgUnit[]
  directory: StaffProfile[]
  canEdit: boolean
}>()
const open = defineModel<boolean>({ required: true })
const emit = defineEmits<{ saved: [] }>()
const { t, locale } = useI18n()
const api = useApi()

const detail = ref<StaffDetail | null>(null)
const loadError = ref('')
const busy = ref(false)
const error = ref('')
const draft = reactive({ employeeId: '', name: '', position: '', unitId: null as string | null, employment: 'active' as Employment, leftOn: null as string | null, reason: '' })
const sup = reactive({ supervisorId: null as string | null, validFrom: bangkokToday(), reason: '' })

const creating = computed(() => !props.staffId)
const unitItems = computed(() =>
  props.units
    .filter(u => !u.activeTo || u.id === detail.value?.unit?.id)
    .map(u => ({ value: u.id, title: `${locale.value === 'en' && u.nameEn ? u.nameEn : u.nameTh} (${u.code})` })),
)
const supervisorItems = computed(() =>
  props.directory
    .filter(p => p.id !== props.staffId && p.employment === 'active')
    .map(p => ({ value: p.id, title: `${p.name} · ${p.employeeId}` })),
)

function reset(d: StaffDetail | null) {
  draft.employeeId = d?.employeeId ?? ''
  draft.name = d?.name ?? props.enrol?.name ?? ''
  draft.position = d?.position ?? ''
  draft.unitId = d?.unit?.id ?? null
  draft.employment = d?.employment ?? 'active'
  draft.leftOn = d?.leftOn ?? null
  draft.reason = ''
  sup.supervisorId = d?.supervisor?.staffId ?? null
  sup.validFrom = bangkokToday()
  sup.reason = ''
}

watch(open, async (v) => {
  if (!v) return
  error.value = ''
  loadError.value = ''
  detail.value = null
  reset(null)
  if (!props.staffId) return
  try {
    detail.value = await api<StaffDetail>(`/hr/staff/${props.staffId}`)
    reset(detail.value)
  } catch (e) {
    loadError.value = t(hrErrorKey(e))
  }
}, { immediate: true })

const dirty = computed(() => {
  const d = detail.value
  if (creating.value) return !!(draft.employeeId || draft.position)
  if (!d) return false
  return draft.employeeId !== d.employeeId || draft.name !== d.name || draft.position !== d.position || draft.unitId !== (d.unit?.id ?? null)
    || draft.employment !== d.employment || draft.leftOn !== d.leftOn || sup.supervisorId !== (d.supervisor?.staffId ?? null)
})
const supervisorChanged = computed(() => !!detail.value && sup.supervisorId !== (detail.value.supervisor?.staffId ?? null))

async function run(fn: () => Promise<void>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}

const save = () => run(async () => {
  if (creating.value) {
    const body: Partial<StaffInput> = { employeeId: draft.employeeId.trim(), name: draft.name.trim(), position: draft.position.trim(), unitId: draft.unitId, personId: props.enrol?.personId ?? null, reason: draft.reason }
    await api('/hr/staff', { method: 'POST', body })
    emit('saved')
    open.value = false
    return
  }
  const d = detail.value!
  const body: StaffPatch = { version: d.version, reason: draft.reason }
  if (draft.employeeId !== d.employeeId) body.employeeId = draft.employeeId.trim()
  if (draft.name !== d.name) body.name = draft.name.trim()
  if (draft.position !== d.position) body.position = draft.position.trim()
  if (draft.unitId !== (d.unit?.id ?? null)) body.unitId = draft.unitId
  if (draft.employment !== d.employment) body.employment = draft.employment
  if (draft.leftOn !== d.leftOn) body.leftOn = draft.leftOn
  if (Object.keys(body).length > 2) detail.value = await api<StaffDetail>(`/hr/staff/${d.id}`, { method: 'PATCH', body })
  if (supervisorChanged.value) {
    detail.value = await api<StaffDetail>(`/hr/staff/${d.id}/supervisor`, { method: 'POST', body: { supervisorId: sup.supervisorId, validFrom: sup.validFrom, reason: sup.reason || draft.reason } })
  }
  emit('saved')
  open.value = false
})

const unlink = () => run(async () => {
  const d = detail.value!
  detail.value = await api<StaffDetail>(`/hr/staff/${d.id}`, { method: 'PATCH', body: { version: d.version, personId: null, reason: draft.reason } })
  emit('saved')
})

/** A claim link held because the record leads people (M2): an HR admin approves or rejects it. */
const decidePending = (approve: boolean) => run(async () => {
  const d = detail.value!
  detail.value = await api<StaffDetail>(`/hr/staff/${d.id}/pending-link`, { method: 'POST', body: { approve, version: d.version, reason: draft.reason } })
  reset(detail.value)
  emit('saved')
})

const revoking = ref<ReportingLine | null>(null)
const revokeReason = ref('')
const revoke = () => run(async () => {
  const l = revoking.value!
  await api(`/hr/lines/${l.id}/revoke`, { method: 'POST', body: { reason: revokeReason.value.trim() } })
  revoking.value = null
  revokeReason.value = ''
  detail.value = await api<StaffDetail>(`/hr/staff/${detail.value!.id}`)
  reset(detail.value)
  emit('saved')
})

const employmentItems = computed(() => (['active', 'left'] as const).map(v => ({ value: v, title: t(`staff.employment.${v}`) })))
</script>

<template>
  <AppDialog v-model="open" size="editor" :busy="busy" :dirty="canEdit && dirty" data-testid="staff-dialog">
    <template #title>
      <template v-if="creating">{{ t(enrol ? 'staff.edit.enrolTitle' : 'staff.edit.createTitle') }} <em v-if="enrol">{{ enrol.name }}</em></template>
      <template v-else>{{ t(canEdit ? 'staff.edit.title' : 'staff.edit.viewTitle') }} <em>{{ detail?.name }}</em></template>
    </template>
    <v-alert v-if="loadError" type="error" variant="tonal" density="compact">{{ loadError }}</v-alert>
    <SkeletonList v-else-if="!creating && !detail" :rows="3" quiet />
    <template v-else>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
      <p v-if="detail" class="text-body-2 text-medium-emphasis mb-4" data-testid="staff-dialog-account">
        <template v-if="detail.username">{{ t('staff.edit.linked', { username: detail.username }) }}</template>
        <template v-else>{{ t('staff.edit.unlinked') }}</template>
        <template v-if="detail.grants.length"> · {{ detail.grants.map(g => t(`staff.grant.${g}`)).join(', ') }}</template>
        <v-btn v-if="canEdit && detail.personId" size="x-small" variant="text" color="error" class="ml-1" :disabled="busy" data-testid="staff-unlink" @click="unlink">{{ t('staff.edit.unlink') }}</v-btn>
        <template v-if="detail.linkSource === 'claim'"><br>{{ t('staff.link.claimHint') }}</template>
      </p>
      <v-alert v-if="detail?.pendingLink" type="warning" variant="tonal" density="compact" class="mb-4" data-testid="staff-pending-link">
        <div class="font-weight-medium">{{ t('staff.link.pending') }}</div>
        <div class="text-body-2">{{ t('staff.link.pendingText', { name: detail.pendingLink.name, username: detail.pendingLink.username }) }}</div>
        <div v-if="canEdit" class="d-flex ga-2 mt-2">
          <v-btn size="small" color="primary" variant="flat" :disabled="busy" data-testid="staff-pending-approve" @click="decidePending(true)">{{ t('staff.link.approve') }}</v-btn>
          <v-btn size="small" variant="text" :disabled="busy" data-testid="staff-pending-reject" @click="decidePending(false)">{{ t('staff.link.reject') }}</v-btn>
        </div>
      </v-alert>
      <div class="staff-form">
        <v-text-field v-model="draft.employeeId" :label="t('staff.field.employeeId')" :readonly="!canEdit" :autofocus="creating" :hint="t('staff.edit.employeeIdHint')" persistent-hint data-testid="staff-employee-id-input" />
        <v-text-field v-model="draft.name" :label="t('staff.field.name')" :readonly="!canEdit" :hint="detail?.personId ? t('staff.edit.nameHint') : undefined" :persistent-hint="!!detail?.personId" data-testid="staff-name-input" />
        <v-text-field v-model="draft.position" :label="t('staff.field.position')" :readonly="!canEdit" data-testid="staff-position-input" />
        <v-autocomplete v-model="draft.unitId" :items="unitItems" :label="t('staff.field.unit')" :readonly="!canEdit" clearable data-testid="staff-unit-input" />
        <template v-if="!creating">
          <v-select v-model="draft.employment" :items="employmentItems" :label="t('staff.field.employment')" :readonly="!canEdit" data-testid="staff-employment-input" />
          <v-text-field v-if="draft.employment === 'left'" v-model="draft.leftOn" type="date" :label="t('staff.field.leftOn')" :readonly="!canEdit" :hint="t('staff.edit.leftHint')" persistent-hint data-testid="staff-left-on-input" />
        </template>
      </div>

      <template v-if="detail">
        <h3 class="text-subtitle-2 mt-4 mb-2">{{ t('staff.field.supervisor') }}</h3>
        <div v-if="canEdit && detail.employment === 'active'" class="staff-form">
          <v-autocomplete v-model="sup.supervisorId" :items="supervisorItems" :label="t('staff.edit.supervisor')" clearable data-testid="staff-supervisor-input" />
          <v-text-field v-if="supervisorChanged" v-model="sup.validFrom" type="date" :label="t('staff.edit.validFrom')" :hint="t('staff.edit.validFromHint')" persistent-hint data-testid="staff-valid-from-input" />
        </div>
        <StaffLines :lines="detail.lines">
          <template #actions="{ line }">
            <v-btn v-if="canEdit && !line.revokedAt" size="x-small" variant="text" :aria-label="t('staff.lines.revokeNamed', { name: line.supervisor.name })" data-testid="staff-line-revoke" @click="revoking = line">{{ t('staff.lines.revoke') }}</v-btn>
          </template>
        </StaffLines>
        <div v-if="revoking" class="staff-revoke mt-2" data-testid="staff-revoke-form">
          <v-text-field v-model="revokeReason" :label="t('staff.lines.revokeReason')" :hint="t('staff.lines.revokeHint')" persistent-hint autofocus />
          <div class="d-flex ga-2 mt-2">
            <v-btn variant="text" :disabled="busy" @click="revoking = null">{{ t('common.cancel') }}</v-btn>
            <v-btn color="error" variant="tonal" :loading="busy" :disabled="!revokeReason.trim()" data-testid="staff-revoke-confirm" @click="revoke">{{ t('staff.lines.revoke') }}</v-btn>
          </div>
        </div>
      </template>

      <v-text-field v-if="canEdit" v-model="draft.reason" class="mt-4" :label="t('staff.edit.reason')" :hint="t('staff.edit.reasonHint')" persistent-hint data-testid="staff-reason-input" />
    </template>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t(canEdit ? 'common.cancel' : 'common.close') }}</v-btn>
      <v-btn v-if="canEdit" color="primary" variant="flat" :loading="busy" :disabled="creating ? !draft.employeeId.trim() || !draft.name.trim() : !dirty" data-testid="staff-save" @click="save">{{ t('common.save') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.staff-form { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 16px 16px; }
.staff-revoke { padding: 12px; border-radius: 8px; background: rgba(var(--v-theme-on-surface), .04); }
</style>
