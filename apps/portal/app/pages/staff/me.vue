<script setup lang="ts">
import type { MyHrAuditEntry, StaffDetail } from '@yoda/shared'
import { auditActionKey, datedFileName } from '~/utils/staff'
import { bangkokToday } from '~/utils/status'
import StaffLines from '~/components/staff/StaffLines.vue'
import StaffRecordFields from '~/components/staff/StaffRecordFields.vue'

/**
 * ข้อมูลของฉัน (staff directory, phase 1): my own staff record, read-only; who read or changed it (§7.2); export
 * my data (PDPA right of access) and print. Not enrolled: who to ask. Corrections go through the HR admins.
 */
const { t } = useI18n()
const api = useApi()
const { me } = useMe()
const { hr, refresh } = useHr()
const { dateTime } = useDateFormat()
const { downloadPath } = useUpload()

const loaded = ref(false)
const loadFailure = ref<unknown>(null)
const detail = ref<StaffDetail | null>(null)
const audit = ref<MyHrAuditEntry[]>([])

async function load() {
  loadFailure.value = null
  const h = await refresh()
  if (!h) {
    loadFailure.value = new Error('load_failed')
    return
  }
  try {
    if (h.module && h.profile) {
      ;[detail.value, audit.value] = await Promise.all([api<StaffDetail>(`/hr/staff/${h.profile.id}`), api<MyHrAuditEntry[]>('/hr/me/audit')])
    }
    loaded.value = true
  } catch (e) {
    loadFailure.value = e
  }
}

const exporting = ref(false)
const exportError = ref('')
async function exportMine() {
  exporting.value = true
  exportError.value = ''
  try {
    await downloadPath('/hr/me/export', datedFileName('my-staff-data', 'json', bangkokToday()))
  } catch (e) {
    exportError.value = t(errorKey(e))
  } finally {
    exporting.value = false
  }
}
const print = () => window.print()

onMounted(load)
</script>

<template>
  <div class="staff-me">
    <PageHeader :title="t('nav.staff.me')">
      <template #meta><span>{{ t('staff.me.hint') }}</span></template>
      <template v-if="detail" #actions>
        <v-btn variant="outlined" prepend-icon="mdi-printer-outline" class="no-print" data-testid="staff-me-print" @click="print">{{ t('staff.me.print') }}</v-btn>
        <v-btn variant="outlined" prepend-icon="mdi-download-outline" class="no-print" :loading="exporting" data-testid="staff-me-export" @click="exportMine">{{ t('staff.me.export') }}</v-btn>
      </template>
    </PageHeader>

    <ErrorState v-if="loadFailure" :error="loadFailure" data-testid="staff-me-error" @retry="load" />
    <v-card v-else-if="!loaded" data-testid="staff-me-loading"><SkeletonDetail /></v-card>
    <EmptyState v-else-if="!hr?.module" icon="mdi-card-account-details-outline" :title="t('staff.off.title')" :text="t('staff.off.text')" data-testid="staff-off" />
    <v-card v-else-if="!hr.enrolled" class="pa-6" data-testid="staff-not-enrolled">
      <div class="d-flex ga-4 align-start">
        <v-icon icon="mdi-account-clock-outline" size="40" color="primary" aria-hidden="true" />
        <div>
          <h2 class="text-h6 mb-1">{{ t('staff.notEnrolled.title') }}</h2>
          <p class="text-body-2 mb-3">{{ t('staff.notEnrolled.text', { username: me?.username ?? '' }) }}</p>
          <p v-if="hr.hrAdmins.length" class="text-body-2 mb-0" data-testid="staff-hr-admins">{{ t('staff.notEnrolled.ask', { names: hr.hrAdmins.join(', ') }) }}</p>
          <p v-else class="text-body-2 text-medium-emphasis mb-0">{{ t('staff.notEnrolled.noAdmin') }}</p>
        </div>
      </div>
    </v-card>
    <template v-else-if="detail">
      <v-alert v-if="exportError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ exportError }}</v-alert>
      <v-card class="pa-5 mb-4" data-testid="staff-me-record">
        <StaffRecordFields :profile="detail" />
        <p class="text-caption text-medium-emphasis mt-4 mb-0">{{ t('staff.me.correct', { names: hr.hrAdmins.join(', ') }) }}</p>
      </v-card>
      <v-card class="pa-5 mb-4">
        <h2 class="text-subtitle-1 font-weight-medium mb-2">{{ t('staff.lines.title') }}</h2>
        <StaffLines :lines="detail.lines" />
      </v-card>
      <v-card class="pa-5" data-testid="staff-me-audit">
        <h2 class="text-subtitle-1 font-weight-medium mb-1">{{ t('staff.me.auditTitle') }}</h2>
        <p class="text-body-2 text-medium-emphasis mb-3">{{ t('staff.me.auditHint') }}</p>
        <p v-if="!audit.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('staff.me.auditEmpty') }}</p>
        <v-table v-else density="compact">
          <thead><tr><th>{{ t('staff.audit.when') }}</th><th>{{ t('staff.audit.who') }}</th><th>{{ t('staff.audit.what') }}</th></tr></thead>
          <tbody>
            <tr v-for="a in audit" :key="a.id" data-testid="staff-me-audit-row">
              <td class="text-no-wrap">{{ dateTime(a.createdAt) }}</td>
              <td>{{ a.actorName ?? t('staff.audit.system') }}</td>
              <td>{{ t(auditActionKey(a.action)) }}</td>
            </tr>
          </tbody>
        </v-table>
      </v-card>
    </template>
  </div>
</template>

<style scoped>
@media print {
  .no-print { display: none !important; }
}
</style>
