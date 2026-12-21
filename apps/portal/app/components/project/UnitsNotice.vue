<script setup lang="ts">
import type { OrgUnitState, OwnerUnitBackfill } from '@yoda/shared'

/**
 * 1.113.4, on the project list for administrators: why no project shows a unit and what to do. The owning unit comes
 * from the staff directory, so with the staff module off (or no unit kept yet) there is nothing to pick; once units
 * exist, the projects still without one can be filled from their PMs' staff unit (what the upgrade did once).
 */
const props = defineProps<{ state: OrgUnitState, unitless: number, filling?: boolean, filled?: OwnerUnitBackfill | null }>()
const emit = defineEmits<{ fill: [] }>()
const { t } = useI18n()
const show = computed(() => props.state !== 'ready' || props.unitless > 0 || !!props.filled)
</script>

<template>
  <v-alert v-if="show" type="info" variant="tonal" density="compact" icon="mdi-domain" data-testid="units-notice" :data-state="state">
    <div class="d-flex flex-wrap align-center ga-2">
      <span class="flex-grow-1">
        <template v-if="state === 'module_off'">{{ t('units.notice.moduleOff') }}</template>
        <template v-else-if="state === 'no_units'">{{ t('units.notice.noUnits') }}</template>
        <template v-else-if="filled && !filled.left">{{ t('units.notice.filledAll', { filled: filled.filled }) }}</template>
        <template v-else-if="filled">{{ t('units.notice.filled', { filled: filled.filled, left: filled.left }) }}</template>
        <template v-else>{{ t('units.notice.unitless', { n: unitless }) }}</template>
      </span>
      <v-btn v-if="state === 'module_off'" size="small" variant="flat" color="primary" to="/admin/people?tab=grants" data-testid="units-notice-module">{{ t('units.notice.openModule') }}</v-btn>
      <v-btn v-else-if="state === 'no_units'" size="small" variant="flat" color="primary" to="/admin/people?tab=units" data-testid="units-notice-units">{{ t('units.notice.openUnits') }}</v-btn>
      <v-btn v-else-if="unitless > 0" size="small" variant="flat" color="primary" prepend-icon="mdi-account-arrow-down-outline" :loading="filling" data-testid="units-notice-fill" @click="emit('fill')">{{ t('units.notice.fill') }}</v-btn>
    </div>
  </v-alert>
</template>
