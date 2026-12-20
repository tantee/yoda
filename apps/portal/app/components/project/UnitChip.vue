<script setup lang="ts">
import type { UnitRef } from '@yoda/shared'
import { unitLabel } from '~/utils/ownerUnits'

/**
 * 1.110.0: the unit that owns a project, as a chip (its code in the tooltip; a closed unit says so). `editable` (a PM
 * of the project or an admin) makes it a button that asks to change it, and shows "set the unit" while none is set.
 */
const props = withDefaults(defineProps<{ unit: UnitRef | null, editable?: boolean, size?: 'x-small' | 'small' }>(), { editable: false, size: 'x-small' })
const emit = defineEmits<{ edit: [] }>()
const { t, locale } = useI18n()
const label = computed(() => (props.unit ? unitLabel(props.unit, locale.value, t('units.closed')) : ''))
</script>

<template>
  <v-chip
    v-if="unit"
    :size="size"
    variant="tonal"
    :color="unit.closed ? undefined : 'secondary'"
    prepend-icon="mdi-domain"
    :append-icon="editable ? 'mdi-pencil-outline' : undefined"
    :title="`${t('units.owner')}: ${label} · ${unit.code}`"
    :aria-label="`${t('units.owner')}: ${label}${editable ? ` (${t('units.change')})` : ''}`"
    v-bind="editable ? { link: true, onClick: () => emit('edit') } : {}"
    class="unit-chip"
    data-testid="unit-chip"
  >{{ label }}</v-chip>
  <v-chip
    v-else-if="editable"
    :size="size"
    variant="outlined"
    color="warning"
    prepend-icon="mdi-domain-plus"
    link
    data-testid="unit-chip-set"
    @click="emit('edit')"
  >{{ t('units.set') }}</v-chip>
</template>

<style scoped>
.unit-chip { max-width: 100%; }
.unit-chip :deep(.v-chip__content) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
