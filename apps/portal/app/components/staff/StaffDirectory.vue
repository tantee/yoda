<script setup lang="ts">
import type { ClaimLinksState, OrgUnit, StaffProfile, UnlinkedPerson } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { datedFileName, staffRows, type EmploymentFilter } from '~/utils/staff'
import { bangkokToday } from '~/utils/status'
import StaffEditDialog from '~/components/staff/StaffEditDialog.vue'
import StaffImportDialog from '~/components/staff/StaffImportDialog.vue'

/**
 * ทะเบียนบุคลากร: the staff directory for HR readers (Admin → บุคลากร). Each load is recorded in the access history
 * of the people listed (§7.2). HR admins add, edit, import and enrol; HR viewers read and export.
 * `view`: the directory itself, or the signed-in staff who have no record yet (enrolment, D18).
 */
defineProps<{ hrAdmin: boolean; view: 'directory' | 'unlinked' }>()
const { t, locale } = useI18n()
const api = useApi()
const { width } = useDisplay()
const stacked = computed(() => width.value < 1024)
const { date, relative } = useDateFormat()
const { downloadPath } = useUpload()

const list = ref<StaffProfile[]>([])
const units = ref<OrgUnit[]>([])
const unlinked = ref<UnlinkedPerson[]>([])
/** Automatic employee-ID links held after a change of the directory's source (1.88.0, M2); an HR admin resumes. */
const claimLinks = ref<ClaimLinksState>({ held: null })
const resuming = ref(false)
const resumeError = ref('')
const loaded = ref(false)
const loadFailure = ref<unknown>(null)
const q = ref('')
const unitId = ref<string | null>(null)
const employment = ref<EmploymentFilter>('active')

async function load() {
  loadFailure.value = null
  try {
    ;[list.value, units.value, unlinked.value, claimLinks.value] = await Promise.all([
      api<StaffProfile[]>('/hr/staff'),
      api<OrgUnit[]>('/hr/units'),
      api<UnlinkedPerson[]>('/hr/unlinked'),
      api<ClaimLinksState>('/hr/claim-links').catch(() => ({ held: null })),
    ])
    loaded.value = true
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(load)
defineExpose({ load })

async function resumeClaims() {
  resuming.value = true
  resumeError.value = ''
  try {
    claimLinks.value = await api<ClaimLinksState>('/hr/claim-links/resume', { method: 'POST', body: { reason: '' } })
    await load()
  } catch {
    resumeError.value = t('staff.claimHold.failed')
  } finally {
    resuming.value = false
  }
}

const rows = computed(() => staffRows(list.value, q.value, unitId.value, employment.value))
const unitItems = computed(() => units.value.map(u => ({ value: u.id, title: `${locale.value === 'en' && u.nameEn ? u.nameEn : u.nameTh} (${u.code})` })))
const employmentItems = computed(() => (['active', 'left', 'all'] as const).map(v => ({ value: v, title: t(`staff.filter.${v}`) })))

const editOpen = ref(false)
const editId = ref<string | null>(null)
const enrol = ref<{ personId: string; name: string } | null>(null)
function openRecord(p: StaffProfile) {
  editId.value = p.id
  enrol.value = null
  editOpen.value = true
}
function openCreate(person: UnlinkedPerson | null = null) {
  editId.value = null
  enrol.value = person ? { personId: person.personId, name: person.name } : null
  editOpen.value = true
}

const importOpen = ref(false)
const exporting = ref(false)
const exportError = ref('')
async function exportAll() {
  exporting.value = true
  exportError.value = ''
  try {
    await downloadPath('/hr/export', datedFileName('staff-directory', 'csv', bangkokToday()))
  } catch (e) {
    exportError.value = t(errorKey(e))
  } finally {
    exporting.value = false
  }
}
const unitLabel = (p: StaffProfile) => (p.unit ? (locale.value === 'en' && p.unit.nameEn ? p.unit.nameEn : p.unit.nameTh) : '–')
</script>

<template>
  <div>
    <div class="staff-toolbar mb-4">
      <template v-if="view === 'directory'">
        <v-text-field v-model="q" :label="t('staff.search')" prepend-inner-icon="mdi-magnify" clearable hide-details class="staff-toolbar__q" data-testid="staff-search" />
        <v-autocomplete v-model="unitId" :items="unitItems" :label="t('staff.field.unit')" clearable hide-details class="staff-toolbar__unit" data-testid="staff-unit-filter" />
        <v-select v-model="employment" :items="employmentItems" :label="t('staff.field.employment')" hide-details class="staff-toolbar__emp" data-testid="staff-employment-filter" />
      </template>
      <div class="staff-toolbar__actions field-actions">
        <v-btn v-if="view === 'directory'" variant="outlined" prepend-icon="mdi-download-outline" :loading="exporting" :title="t('staff.exportHint')" data-testid="staff-export" @click="exportAll">{{ t('staff.export') }}</v-btn>
        <template v-if="hrAdmin && view === 'directory'">
          <v-btn variant="outlined" prepend-icon="mdi-upload-outline" data-testid="staff-import" @click="importOpen = true">{{ t('staff.import.open') }}</v-btn>
          <v-btn color="primary" variant="flat" prepend-icon="mdi-plus" data-testid="staff-add" @click="openCreate()">{{ t('staff.add') }}</v-btn>
        </template>
      </div>
    </div>
    <v-alert v-if="exportError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ exportError }}</v-alert>
    <v-alert v-if="claimLinks.held" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="staff-claims-held">
      <div>{{ t('staff.claimHold.text', { at: date(claimLinks.held.since), by: claimLinks.held.byName ?? '–', attr: claimLinks.held.to || '–', host: claimLinks.held.host }) }}</div>
      <div v-if="resumeError" class="text-error mt-1">{{ resumeError }}</div>
      <v-btn v-if="hrAdmin" variant="flat" color="warning" size="small" class="mt-2" prepend-icon="mdi-link-variant" :loading="resuming" data-testid="staff-claims-resume" @click="resumeClaims">{{ t('staff.claimHold.resume') }}</v-btn>
    </v-alert>
    <p class="text-caption text-medium-emphasis mb-3"><v-icon icon="mdi-eye-outline" size="x-small" aria-hidden="true" /> {{ t('staff.auditNote') }}</p>

    <ErrorState v-if="loadFailure" :error="loadFailure" data-testid="staff-error" @retry="load" />
    <v-card v-else-if="!loaded" data-testid="staff-loading"><SkeletonList :rows="6" quiet /></v-card>

    <template v-else-if="view === 'unlinked'">
      <EmptyState v-if="!unlinked.length" icon="mdi-account-check-outline" :title="t('staff.unlinked.empty')" data-testid="staff-unlinked-empty" />
      <v-card v-else data-testid="staff-unlinked">
        <p class="text-body-2 text-medium-emphasis px-4 pt-4 mb-2">{{ t('staff.unlinked.hint') }}</p>
        <v-table>
          <thead><tr><th>{{ t('staff.field.name') }}</th><th>{{ t('staff.field.username') }}</th><th>{{ t('staff.unlinked.lastSeen') }}</th><th><span class="d-sr-only">{{ t('people.actions') }}</span></th></tr></thead>
          <tbody>
            <tr v-for="u in unlinked" :key="u.personId" data-testid="staff-unlinked-row">
              <td class="font-weight-medium">{{ u.name }}</td>
              <td>{{ u.username }}</td>
              <td>{{ relative(u.lastSeenAt) }}</td>
              <td class="text-right"><v-btn v-if="hrAdmin" size="small" variant="text" color="primary" :aria-label="t('staff.unlinked.enrolNamed', { name: u.name })" data-testid="staff-enrol" @click="openCreate(u)">{{ t('staff.unlinked.enrol') }}</v-btn></td>
            </tr>
          </tbody>
        </v-table>
      </v-card>
    </template>

    <template v-else>
      <EmptyState v-if="!rows.length" icon="mdi-account-search-outline" :title="list.length ? t('staff.emptyFiltered') : t('staff.empty')" :text="list.length || !hrAdmin ? undefined : t('staff.emptyText')" data-testid="staff-empty" />
      <v-card v-else data-testid="staff-list">
        <v-table v-if="!stacked" class="staff-table">
          <thead>
            <tr>
              <th>{{ t('staff.field.name') }}</th>
              <th>{{ t('staff.field.employeeId') }}</th>
              <th>{{ t('staff.field.position') }}</th>
              <th>{{ t('staff.field.unit') }}</th>
              <th>{{ t('staff.field.supervisor') }}</th>
              <th>{{ t('staff.field.grants') }}</th>
              <th><span class="d-sr-only">{{ t('people.actions') }}</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in rows" :key="p.id" :class="{ 'staff-row--left': p.employment === 'left' }" data-testid="staff-row">
              <td>
                <div class="font-weight-medium">{{ p.name }}</div>
                <div class="text-caption text-medium-emphasis">
                  <template v-if="p.username">{{ p.username }}</template>
                  <span v-else class="text-warning">{{ t('staff.notLinked') }}</span>
                  <v-chip v-if="p.linkSource === 'claim'" size="x-small" variant="tonal" color="info" class="ml-1" :title="t('staff.link.claimHint')" data-testid="staff-link-claim">{{ t('staff.link.claim') }}</v-chip>
                  <v-chip v-if="p.pendingLink" size="x-small" variant="tonal" color="warning" class="ml-1" data-testid="staff-link-pending">{{ t('staff.link.pending') }}</v-chip>
                  <template v-if="p.employment === 'left'"> · {{ t('staff.employment.left') }} {{ date(p.leftOn) }}</template>
                </div>
              </td>
              <td class="staff-table__mono">{{ p.employeeId }}</td>
              <td>{{ p.position || '–' }}</td>
              <td>{{ unitLabel(p) }}</td>
              <td>{{ p.supervisor?.name ?? '–' }}</td>
              <td>
                <div v-if="p.grants.length" class="d-flex flex-wrap ga-1"><v-chip v-for="g in p.grants" :key="g" size="x-small" variant="tonal" color="secondary">{{ t(`staff.grant.${g}`) }}</v-chip></div>
                <span v-else class="text-medium-emphasis">–</span>
              </td>
              <td class="text-right"><v-btn size="small" variant="text" color="primary" :aria-label="t(hrAdmin ? 'staff.editNamed' : 'staff.viewNamed', { name: p.name })" data-testid="staff-open" @click="openRecord(p)">{{ t(hrAdmin ? 'people.edit' : 'staff.view') }}</v-btn></td>
            </tr>
          </tbody>
        </v-table>
        <ul v-else class="staff-stack">
          <li v-for="p in rows" :key="p.id" data-testid="staff-row">
            <div class="d-flex align-center ga-2">
              <div class="flex-grow-1 min-w-0">
                <div class="font-weight-medium">{{ p.name }} <span class="text-medium-emphasis">· {{ p.employeeId }}</span></div>
                <div class="text-caption text-medium-emphasis">{{ [p.position, unitLabel(p), p.supervisor?.name].filter(Boolean).join(' · ') }}</div>
              </div>
              <v-btn size="small" variant="text" color="primary" data-testid="staff-open" @click="openRecord(p)">{{ t(hrAdmin ? 'people.edit' : 'staff.view') }}</v-btn>
            </div>
          </li>
        </ul>
      </v-card>
    </template>

    <StaffEditDialog v-model="editOpen" :staff-id="editId" :enrol="enrol" :units="units" :directory="list" :can-edit="hrAdmin" @saved="load" />
    <StaffImportDialog v-if="hrAdmin" v-model="importOpen" @applied="load" />
  </div>
</template>

<style scoped>
.staff-toolbar { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
.staff-toolbar__q { flex: 1 1 260px; max-width: 380px; }
.staff-toolbar__unit { flex: 0 1 260px; min-width: 200px; }
.staff-toolbar__emp { flex: 0 1 180px; min-width: 150px; }
.staff-toolbar__actions { display: flex; flex-wrap: wrap; gap: 8px; margin-left: auto; }
.staff-table :deep(th) { white-space: nowrap; }
.staff-table__mono { font-variant-numeric: tabular-nums; }
.staff-row--left > td { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.staff-stack { list-style: none; margin: 0; padding: 0; }
.staff-stack li { padding: 12px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.staff-stack li:first-child { border-top: 0; }
.min-w-0 { min-width: 0; }
</style>
