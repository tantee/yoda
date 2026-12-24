<script setup lang="ts">
import type { LocationQueryRaw } from 'vue-router'
import { computed, useI18n } from '#imports'
import { projectTabLabel, projectTabTestId, type ProjectSection, type ProjectTab } from '~/utils/projectTabs'

/**
 * The sub-tabs of a project section: a segmented row, or for Settings a side menu that becomes a row of chips on
 * narrow screens (as in System settings). Links, so a sub-tab opens in a new window too.
 */
const props = defineProps<{
  section: ProjectSection
  tab: ProjectTab
  to: (tab: ProjectTab) => { query: LocationQueryRaw }
  counts?: Partial<Record<ProjectTab, number>>
}>()
const { t } = useI18n()
const ICONS: Partial<Record<ProjectTab, string>> = {
  overview: 'mdi-account-multiple-outline',
  general: 'mdi-tune',
  ai: 'mdi-creation-outline',
  bot: 'mdi-robot-happy-outline',
  baseline: 'mdi-console',
}
const side = computed(() => props.section.key === 'settings')
</script>

<template>
  <nav class="sub-nav" :class="side ? 'sub-nav--side' : 'sub-nav--row'" :aria-label="t(`projects.sections.${section.key}`)" data-testid="project-sub-nav">
    <NuxtLink
      v-for="s in section.tabs"
      :key="s"
      :to="to(s)"
      class="sub-nav__item"
      :class="{ 'sub-nav__item--active': s === tab }"
      :aria-current="s === tab ? 'page' : undefined"
      :data-testid="projectTabTestId(s)"
    >
      <v-icon v-if="side" :icon="ICONS[s]" size="20" aria-hidden="true" />
      <span>{{ t(projectTabLabel(s)) }}</span>
      <span v-if="counts?.[s] !== undefined" class="count-pill">{{ counts[s] }}</span>
    </NuxtLink>
  </nav>
</template>

<style scoped>
.sub-nav { scrollbar-width: none; }
.sub-nav__item { display: flex; align-items: center; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); text-decoration: none; }
.sub-nav__item:not(.sub-nav__item--active):hover { background: rgba(var(--v-theme-on-surface), .04); }
.sub-nav__item--active { background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); font-weight: 500; }
.sub-nav--row { display: flex; width: fit-content; max-width: 100%; overflow-x: auto; margin-bottom: 16px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.sub-nav--row .sub-nav__item { flex: none; gap: 8px; min-height: 36px; padding: 6px 14px; font-size: .875rem; white-space: nowrap; }
.sub-nav--row .sub-nav__item + .sub-nav__item { border-left: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.sub-nav__item:focus-visible { outline-offset: -2px; }
.sub-nav--side { display: flex; flex-direction: column; gap: 2px; position: sticky; top: 80px; }
.sub-nav--side .sub-nav__item { gap: 12px; min-height: 40px; padding: 8px 12px; border-radius: 8px; font-size: .9375rem; }
@media (max-width: 959px) {
  .sub-nav--side { position: static; flex-direction: row; overflow-x: auto; gap: 8px; padding-bottom: 4px; }
  .sub-nav--side .sub-nav__item { flex: none; padding: 6px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); white-space: nowrap; }
  .sub-nav--side .sub-nav__item--active { border-color: transparent; }
}
</style>
