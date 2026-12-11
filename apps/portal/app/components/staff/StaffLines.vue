<script setup lang="ts">
import type { ReportingLine } from '@yoda/shared'

/** A person's supervisor history, newest first: who, from when, until when; revoked lines struck through. */
defineProps<{ lines: ReportingLine[] }>()
defineSlots<{ actions?: (p: { line: ReportingLine }) => unknown }>()
const { t } = useI18n()
const { date } = useDateFormat()
</script>

<template>
  <p v-if="!lines.length" class="text-body-2 text-medium-emphasis mb-0" data-testid="staff-lines-empty">{{ t('staff.lines.empty') }}</p>
  <ul v-else class="staff-lines" data-testid="staff-lines">
    <li v-for="l in lines" :key="l.id" :class="{ 'staff-lines--revoked': l.revokedAt }" data-testid="staff-line">
      <div class="flex-grow-1 min-w-0">
        <div>
          <span class="font-weight-medium">{{ l.supervisor.name }}</span>
          <span class="text-medium-emphasis"> · {{ l.supervisor.employeeId }}</span>
          <v-chip v-if="l.current" size="x-small" color="primary" variant="tonal" class="ml-2">{{ t('staff.lines.current') }}</v-chip>
          <v-chip v-else-if="l.revokedAt" size="x-small" variant="tonal" class="ml-2">{{ t('staff.lines.revoked') }}</v-chip>
        </div>
        <div class="text-caption text-medium-emphasis">
          {{ date(l.validFrom) }} – {{ l.validTo ? date(l.validTo) : t('staff.lines.open') }}<template v-if="l.reason"> · {{ l.reason }}</template>
        </div>
      </div>
      <slot name="actions" :line="l" />
    </li>
  </ul>
</template>

<style scoped>
.staff-lines { list-style: none; margin: 0; padding: 0; }
.staff-lines li { display: flex; align-items: center; gap: 8px; padding: 8px 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.staff-lines li:first-child { border-top: 0; }
.staff-lines--revoked .font-weight-medium { text-decoration: line-through; }
.min-w-0 { min-width: 0; }
</style>
