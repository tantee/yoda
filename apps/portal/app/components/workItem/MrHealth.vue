<script setup lang="ts">
import { healthState, type MrHealth } from '@yoda/shared'

/**
 * Large projects §4.3 / D4: a merge request's branch health as the host last reported it: up to date, behind its target,
 * conflicts, or may conflict with another open change to the same files. "อัปเดตจาก main" merges the target into the
 * branch on the host (a merge commit, never a force push). Phase D: on a conflict, "ให้ AI แก้ conflict" asks a runner agent to
 * propose a resolution (a resolve branch and its MR); its page shows the diff for a person to confirm or override.
 */
const props = defineProps<{ mergeRequestId: string; health: MrHealth; open: boolean; canUpdate?: boolean }>()
const emit = defineEmits<{ updated: [] }>()

const { t } = useI18n()
const { relative } = useDateFormat()
const api = useApi()
const busy = ref(false)
const message = ref('')
const failed = ref(false)

const state = computed(() => healthState(props.health))
const COLORS = { unknown: 'default', conflicts: 'error', overlap: 'warning', behind: 'info', up_to_date: 'success' } as const
const ICONS = { unknown: 'mdi-help-circle-outline', conflicts: 'mdi-source-branch-remove', overlap: 'mdi-file-alert-outline', behind: 'mdi-source-branch-sync', up_to_date: 'mdi-source-branch-check' } as const
const target = computed(() => props.health.targetBranch ?? 'main')
const label = computed(() =>
  state.value === 'behind' ? t('health.behind', { n: props.health.behindBy ?? 0, branch: target.value }) : t(`health.${state.value}`, { branch: target.value }),
)
// An overlap alone is no reason to update: only when the branch is also behind (or not counted yet).
const showUpdate = computed(() => props.open && props.canUpdate && (state.value === 'behind' || state.value === 'conflicts' || (state.value === 'overlap' && props.health.behindBy !== 0)))

const LIVE = ['requested', 'checking', 'proposed', 'needs_attention', 'applying']
const resolution = computed(() => props.health.resolution ?? null)
const liveResolution = computed(() => !!resolution.value && LIVE.includes(resolution.value.state))
const showResolve = computed(() => props.open && props.canUpdate && state.value === 'conflicts' && !liveResolution.value)
const RES_COLORS: Record<string, string> = { proposed: 'primary', needs_attention: 'warning', applied: 'success', failed: 'error', rejected: 'default', manual: 'default', requested: 'info', checking: 'info', applying: 'info', superseded: 'default' }

async function resolve() {
  busy.value = true
  message.value = ''
  failed.value = false
  try {
    const r = await api<{ resolution: { id: string } }>(`/merge-requests/${props.mergeRequestId}/resolve-conflicts`, { method: 'POST' })
    message.value = t('health.resolveRequested')
    emit('updated')
    await navigateTo(`/conflict-resolutions/${r.resolution.id}`)
  } catch (e) {
    failed.value = true
    message.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

async function update() {
  busy.value = true
  message.value = ''
  failed.value = false
  try {
    const r = await api<{ updated: boolean; conflicts: boolean }>(`/merge-requests/${props.mergeRequestId}/update-branch`, { method: 'POST' })
    failed.value = !r.updated
    message.value = r.conflicts ? t('health.updateConflicts', { branch: target.value }) : r.updated ? t('health.updateDone', { branch: target.value }) : t('health.updateNothing')
    emit('updated')
  } catch (e) {
    failed.value = true
    const reason = (e as { data?: { reason?: string } })?.data?.reason
    message.value = reason?.startsWith('host_') ? t('health.updateHostError') : t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="open" class="mr-health" data-testid="mr-health" :data-state="state">
    <div class="d-flex align-center flex-wrap ga-2">
      <v-chip size="x-small" :color="COLORS[state]" variant="tonal" :prepend-icon="ICONS[state]" data-testid="mr-health-chip">{{ label }}</v-chip>
      <v-chip
        v-if="(state === 'conflicts' || state === 'overlap') && (health.behindBy ?? 0) > 0"
        size="x-small"
        color="info"
        variant="tonal"
        :prepend-icon="ICONS.behind"
        data-testid="mr-health-behind"
      >{{ t('health.behind', { n: health.behindBy, branch: target }) }}</v-chip>
      <span v-if="health.checkedAt" class="text-caption text-medium-emphasis">{{ t('health.checked', { when: relative(health.checkedAt) }) }}</span>
      <v-btn
        v-if="showUpdate"
        size="x-small"
        variant="tonal"
        color="primary"
        prepend-icon="mdi-source-merge"
        :loading="busy"
        data-testid="mr-update-branch"
        @click="update"
      >{{ t('health.update', { branch: target }) }}</v-btn>
      <v-btn
        v-if="showResolve"
        size="x-small"
        variant="tonal"
        color="secondary"
        prepend-icon="mdi-robot-outline"
        :loading="busy"
        data-testid="mr-resolve-conflicts"
        @click="resolve"
      >{{ t('health.resolve') }}</v-btn>
      <v-chip
        v-if="resolution"
        size="x-small"
        :color="RES_COLORS[resolution.state] ?? 'default'"
        variant="tonal"
        prepend-icon="mdi-source-merge"
        link
        data-testid="mr-resolution"
        @click="navigateTo(`/conflict-resolutions/${resolution.id}`)"
      >{{ t('health.resolution', { state: t(`conflicts.state.${resolution.state}`) }) }}</v-chip>
    </div>
    <div v-if="health.overlaps.length" class="text-caption text-medium-emphasis mt-1" data-testid="mr-health-overlaps">
      <div v-for="o in health.overlaps" :key="o.mergeRequestId">
        {{ t('health.overlapWith') }} <a :href="o.url" target="_blank" rel="noopener noreferrer">!{{ o.mrIid }}</a>:
        <code v-for="(f, i) in o.files" :key="f" class="mr-health__file">{{ f }}<template v-if="i < o.files.length - 1">, </template></code>
      </div>
    </div>
    <v-alert v-if="message" :type="failed ? 'warning' : 'success'" variant="tonal" density="compact" class="mt-2" data-testid="mr-update-result">{{ message }}</v-alert>
  </div>
</template>

<style scoped>
.mr-health { margin-top: 4px; }
.mr-health__file { font-size: .75rem; overflow-wrap: anywhere; }
</style>
