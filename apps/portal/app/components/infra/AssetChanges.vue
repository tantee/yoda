<script setup lang="ts">
import type { InfraAsset, ServerProfile } from '@yoda/shared'
import { changeBlock } from '~/utils/infraChanges'

/**
 * ประวัติการเปลี่ยนแปลง of one asset (1.125.0, owner report: the empty tab named a button that was not there). The
 * request button is offered in the empty tab too; without it, the text says why. A server's plans and runs are in the
 * list, and its latest read-only run is linked, so the tab never looks as if nothing happened.
 */
const props = defineProps<{ asset: InfraAsset; canRequest: boolean }>()
const emit = defineEmits<{ request: []; server: [sub: 'overview' | 'runs'] }>()
const { t } = useI18n()
const { dateTime, relative } = useDateFormat()
const api = useApi()

const isServer = computed(() => props.asset.kind === 'host' || props.asset.kind === 'vm')
const profile = ref<ServerProfile | null>(null)
watch(() => props.asset.id, async (id) => {
  profile.value = null
  if (!isServer.value) return
  const p = await api<ServerProfile>(`/infra/assets/${id}/profile`).catch(() => null)
  if (id === props.asset.id) profile.value = p
}, { immediate: true })

const latestRun = computed(() => profile.value?.runs[0] ?? null)
const block = computed(() => (props.canRequest ? null : changeBlock(props.asset)))
const project = computed(() => (props.asset.projects.find((p) => p.relation === 'owns') ?? props.asset.projects[0])?.projectName ?? null)
const why = computed(() => (block.value === 'noRight' && !project.value ? 'noRightNoProject' : block.value))
/** Someone who runs the server without the right to edit its record (OPS) still asks for work on it in the chat. */
const viaChat = computed(() => block.value === 'noRight' && !!profile.value?.access?.ready && profile.value.access.canOperate)
</script>

<template>
  <div>
    <p v-if="latestRun" class="text-body-2 text-medium-emphasis mb-3" data-testid="infra-latest-run">
      {{ t('infra.request.lastRun', { kind: t(`infra.ssh.jobKind.${latestRun.kind}`) }) }}
      <span :title="dateTime(latestRun.createdAt)">{{ relative(latestRun.createdAt) }}</span> ·
      <a href="#" role="button" data-testid="infra-latest-run-open" @click.prevent="emit('server', 'runs')">{{ t('infra.request.seeRuns') }}</a>
    </p>
    <InfraChangeHistory :key="asset.id" :asset-id="asset.id" :server="isServer">
      <template #empty>
        <EmptyState icon="mdi-history" data-testid="infra-changes-empty" :title="t('infra.request.empty')" :text="why ? t(`infra.request.why.${why}`, { project: project ?? '' }) : t('infra.request.emptyHint')">
          <v-btn v-if="canRequest" color="primary" variant="flat" prepend-icon="mdi-robot-outline" data-testid="infra-changes-request" @click="emit('request')">{{ t('infra.actions.change') }}</v-btn>
          <div v-else-if="viaChat" class="via-chat">
            <p class="text-body-2 text-medium-emphasis mb-3">{{ t('infra.request.viaChat', { name: asset.name }) }}</p>
            <v-btn variant="tonal" prepend-icon="mdi-message-text-outline" to="/chat" data-testid="infra-changes-chat">{{ t('infra.request.openChat') }}</v-btn>
          </div>
        </EmptyState>
      </template>
    </InfraChangeHistory>
  </div>
</template>

<style scoped>
.via-chat { flex: 1 0 100%; overflow-wrap: anywhere; }
</style>
