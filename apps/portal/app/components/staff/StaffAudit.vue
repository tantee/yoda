<script setup lang="ts">
import type { HrAuditEntry } from '@yoda/shared'
import { auditActionKey } from '~/utils/staff'

/**
 * ประวัติการเข้าถึง (HR admins): every write and every read of another person's HR data, newest first (§6.1, §7.2).
 * Kept apart from the record it describes: nobody edits or deletes it from the portal.
 */
const { t } = useI18n()
const api = useApi()
const { dateTime } = useDateFormat()
const entries = ref<HrAuditEntry[]>([])
const loaded = ref(false)
const loadFailure = ref<unknown>(null)
const action = ref<string | null>(null)

async function load() {
  loadFailure.value = null
  try {
    entries.value = await api<HrAuditEntry[]>('/hr/audit')
    loaded.value = true
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(load)

const actionItems = computed(() => [...new Set(entries.value.map(e => e.action))].map(a => ({ value: a, title: t(auditActionKey(a)) })))
const rows = computed(() => entries.value.filter(e => !action.value || e.action === action.value))
/** A short "what changed" line: the after values (or the import's counts), never more than a line. */
function summary(e: HrAuditEntry): string {
  const after = e.after ?? {}
  if ('counts' in after) {
    const c = after.counts as Record<string, number>
    return t('staff.audit.importCounts', { create: c.create ?? 0, update: c.update ?? 0 })
  }
  return Object.entries(after).filter(([, v]) => v !== null && typeof v !== 'object').map(([k, v]) => `${k}: ${String(v)}`).join(', ')
}
</script>

<template>
  <div>
    <div class="d-flex flex-wrap ga-3 align-center mb-4">
      <v-select v-model="action" :items="actionItems" :label="t('staff.audit.what')" clearable hide-details style="max-width: 260px" data-testid="audit-filter" />
      <span class="text-caption text-medium-emphasis">{{ t('staff.audit.hint') }}</span>
    </div>
    <ErrorState v-if="loadFailure" :error="loadFailure" @retry="load" />
    <v-card v-else-if="!loaded"><SkeletonList :rows="6" quiet /></v-card>
    <EmptyState v-else-if="!rows.length" icon="mdi-history" :title="t('staff.audit.empty')" data-testid="audit-empty" />
    <v-card v-else data-testid="audit-list">
      <v-table density="compact">
        <thead><tr><th>{{ t('staff.audit.when') }}</th><th>{{ t('staff.audit.who') }}</th><th>{{ t('staff.audit.what') }}</th><th>{{ t('staff.audit.subject') }}</th><th>{{ t('staff.audit.details') }}</th></tr></thead>
        <tbody>
          <tr v-for="e in rows" :key="e.id" data-testid="audit-row">
            <td class="text-no-wrap">{{ dateTime(e.createdAt) }}</td>
            <td>{{ e.actorName ?? t('staff.audit.system') }}</td>
            <td>{{ t(auditActionKey(e.action)) }}</td>
            <td>{{ e.subjectName ?? (e.subjectCount > 1 ? t('staff.audit.subjects', { n: e.subjectCount }) : '–') }}</td>
            <td class="text-caption">{{ [summary(e), e.reason].filter(Boolean).join(' · ') || '–' }}</td>
          </tr>
        </tbody>
      </v-table>
    </v-card>
  </div>
</template>
