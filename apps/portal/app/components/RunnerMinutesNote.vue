<script setup lang="ts">
import type { RunnerMinutesUse } from '@yoda/shared'
import { computed, onMounted, ref, useApi, useI18n } from '#imports'
import { minutesLines, minutesSetting } from '~/utils/runnerMinutes'

/**
 * Runner minutes nearly (80%) or fully used (1.122.3): how much of which limit, with a link to the setting for an
 * admin and who can raise it for everyone else. Given `minutes`, or reads the project's own. Nothing while there is
 * room, but for `stopped`: the work stopped (or waited) for them, so it also says when there is room again.
 * `onSettings`: beside the project's own setting, which needs no link to itself.
 */
const props = defineProps<{ projectId: string; minutes?: RunnerMinutesUse | null; stopped?: boolean; onSettings?: boolean }>()
const { t, locale } = useI18n()
const api = useApi()
const read = ref<RunnerMinutesUse | null>(null)
const use = computed(() => props.minutes ?? read.value)
const lines = computed(() => (use.value ? minutesLines(use.value) : []))
const room = computed(() => !!props.stopped && !!use.value && !lines.value.some(l => l.level === 'used_up'))
const num = (n: number) => n.toLocaleString(locale.value)

onMounted(async () => {
  if (props.minutes) return
  // The words beside this note already say the minutes are used up: without the numbers they still stand.
  read.value = await api<RunnerMinutesUse>(`/projects/${props.projectId}/runner-minutes`).catch(() => null)
})
</script>

<template>
  <div v-if="use && (lines.length || room)" class="minutes-note text-body-2" data-testid="runner-minutes-note">
    <p v-for="l in lines" :key="l.of" class="mb-1 tabular-nums" :data-limit="l.of" :data-level="l.level">
      {{ t(`ai.runnerMinutes.note.${l.of}.${l.level}`, { used: num(l.used), limit: num(l.limit) }) }}
      <NuxtLink v-if="use.canChange && !(onSettings && l.of === 'project')" :to="minutesSetting(l.of, projectId)" class="text-primary" data-testid="runner-minutes-change">{{ t(`ai.runnerMinutes.note.change.${l.of}`) }}</NuxtLink>
    </p>
    <p v-if="lines.length && !use.canChange" class="mb-0" data-testid="runner-minutes-who">{{ t('ai.runnerMinutes.note.who') }}</p>
    <p v-if="room" class="mb-0 tabular-nums" data-testid="runner-minutes-room">
      {{ use.limit === null ? t('ai.runnerMinutes.note.roomNoLimit', { used: num(use.used) }) : t('ai.runnerMinutes.note.room', { used: num(use.used), limit: num(use.limit) }) }}
    </p>
  </div>
</template>

<style scoped>
.minutes-note { overflow-wrap: anywhere; }
</style>
