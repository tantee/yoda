<script setup lang="ts">
import { unitOptions } from '~/utils/ownerUnits'
import type { OrgUnitOption, OrgUnitState } from '@yoda/shared'

/**
 * 1.108.0: the unit filter of the project list, the directory and the to-do list: one unit, its sub-units included
 * (the server walks the tree). 1.113.4: while there is no unit to pick (the staff module is off, or HR keeps none yet)
 * it stays on the page, disabled, and says why, instead of hiding (an owner looking for it could not find it).
 */
const model = defineModel<string | null>({ default: null })
const props = withDefaults(defineProps<{ units: readonly OrgUnitOption[], state?: OrgUnitState | null }>(), { state: null })
const { t, locale } = useI18n()
const items = computed(() => unitOptions(props.units, locale.value))
const empty = computed(() => !props.units.length)
const emptyText = computed(() => (props.state === 'module_off' ? t('units.filterModuleOff') : t('units.filterNoUnits')))
</script>

<template>
  <v-select
    v-if="state"
    v-model="model"
    :items="items"
    item-title="title"
    item-value="value"
    :placeholder="empty ? emptyText : t('units.all')"
    :aria-label="t('units.filter')"
    :title="empty ? emptyText : undefined"
    :disabled="empty"
    :hint="model ? t('units.filterHint') : undefined"
    :persistent-hint="!!model"
    prepend-inner-icon="mdi-domain"
    clearable
    persistent-placeholder
    density="compact"
    class="unit-filter"
    data-testid="unit-filter"
  >
    <template #item="{ props: itemProps, item }">
      <v-list-item v-bind="itemProps" :title="undefined" :style="{ paddingInlineStart: `${16 + item.raw.depth * 16}px` }" data-testid="unit-filter-item">
        <span :class="{ 'text-medium-emphasis': item.raw.closed }">{{ item.raw.title }}</span>
        <span class="text-caption text-medium-emphasis"> · {{ item.raw.code }}<template v-if="item.raw.closed"> · {{ t('units.closed') }}</template></span>
      </v-list-item>
    </template>
  </v-select>
</template>

<style scoped>
.unit-filter { width: 280px; flex: 0 1 280px; max-width: 100%; }
</style>
