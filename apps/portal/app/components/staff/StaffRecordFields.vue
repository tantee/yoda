<script setup lang="ts">
import type { StaffProfile } from '@yoda/shared'

/** One staff record's fields as a read-only list (ข้อมูลของฉัน, ทีมของฉัน, the directory's dialog). */
defineProps<{ profile: StaffProfile }>()
const { t, locale } = useI18n()
const { date } = useDateFormat()
const unitName = (u: StaffProfile['unit']) => (u ? (locale.value === 'en' && u.nameEn ? u.nameEn : u.nameTh) : '')
</script>

<template>
  <dl class="staff-fields" data-testid="staff-fields">
    <div><dt>{{ t('staff.field.employeeId') }}</dt><dd class="staff-fields__mono" data-testid="staff-employee-id">{{ profile.employeeId }}</dd></div>
    <div><dt>{{ t('staff.field.name') }}</dt><dd>{{ profile.name }}</dd></div>
    <div><dt>{{ t('staff.field.position') }}</dt><dd>{{ profile.position || '–' }}</dd></div>
    <div><dt>{{ t('staff.field.unit') }}</dt><dd>{{ profile.unit ? `${unitName(profile.unit)} (${profile.unit.code})` : '–' }}</dd></div>
    <div>
      <dt>{{ t('staff.field.supervisor') }}</dt>
      <dd data-testid="staff-supervisor">
        <template v-if="profile.supervisor">{{ profile.supervisor.name }} <span class="text-medium-emphasis">· {{ t('staff.since', { date: date(profile.supervisorSince) }) }}</span></template>
        <template v-else>–</template>
      </dd>
    </div>
    <div>
      <dt>{{ t('staff.field.employment') }}</dt>
      <dd>
        <v-chip size="x-small" variant="tonal" :color="profile.employment === 'active' ? 'success' : undefined">{{ t(`staff.employment.${profile.employment}`) }}</v-chip>
        <span v-if="profile.leftOn" class="text-medium-emphasis ml-1">{{ date(profile.leftOn) }}</span>
      </dd>
    </div>
    <div v-if="profile.username"><dt>{{ t('staff.field.username') }}</dt><dd>{{ profile.username }}</dd></div>
  </dl>
</template>

<style scoped>
.staff-fields { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 16px 24px; margin: 0; }
.staff-fields dt { font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); margin-bottom: 2px; }
.staff-fields dd { margin: 0; overflow-wrap: anywhere; }
.staff-fields__mono { font-variant-numeric: tabular-nums; letter-spacing: .02em; }
</style>
