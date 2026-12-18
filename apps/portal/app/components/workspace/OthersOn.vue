<script setup lang="ts">
import { computed, inject, useI18n } from '#imports'
import { initials, othersOn, teamColour, WORKSPACE_TEAM } from '~/utils/workspaceTeam'

/**
 * 1.98.0: who else has this element open right now (small avatars in their colours, a ring when they are editing it).
 * Nothing without the workspace page's team context (the dev mockup).
 */
const props = defineProps<{ id: string }>()
const { t } = useI18n()
const team = inject(WORKSPACE_TEAM, null)
const here = computed(() => (team ? (othersOn(team.present.value, team.meId.value).get(props.id) ?? []) : []))
</script>

<template>
  <span v-if="here.length" class="ws-others" :data-testid="`ws-others-${id}`">
    <span
      v-for="p in here"
      :key="p.personId"
      class="ws-others__dot"
      :class="{ 'ws-others__dot--editing': p.editing }"
      :style="{ background: teamColour(p.personId), '--ring': teamColour(p.personId) }"
      :title="`${p.name}: ${t(p.editing ? 'workspace.team.editing' : 'workspace.team.looking', { id })}`"
      >{{ initials(p.name) }}</span
    >
  </span>
</template>

<style scoped>
.ws-others { display: inline-flex; gap: 2px; margin-left: 4px; }
.ws-others__dot { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; border-radius: 50%; color: #fff; font-size: 8px; font-weight: 700; }
.ws-others__dot--editing { box-shadow: 0 0 0 2px rgb(var(--v-theme-surface)), 0 0 0 3px var(--ring); }
</style>
