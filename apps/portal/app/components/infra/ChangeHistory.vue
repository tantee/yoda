<script setup lang="ts">
import type { InfraChangeView } from '@yoda/shared'
import { changeLive } from '~/utils/infraChanges'
import { planLive, type HostPlan } from '~/utils/infraOps'

/**
 * ประวัติการเปลี่ยนแปลง (infra assets §10): the changes of a project or of one asset, newest first, each as a compact
 * plan card. Polls while a change is still moving. 1.125.0: a server's plans and runs stand among them (`server`), and
 * the caller words the empty state (`empty` slot); on a project's tab `canRequest` is whether its button is there.
 */
const props = defineProps<{ projectId?: string; assetId?: string; server?: boolean; canRequest?: boolean }>()
const { t } = useI18n()
const api = useApi()
const changes = ref<InfraChangeView[] | null>(null)
const plans = ref<HostPlan[]>([])
const plansFailed = ref(false)
const loadError = ref<unknown>(null)
let timer: ReturnType<typeof setTimeout> | null = null

async function loadPlans() {
  if (!props.server || !props.assetId) return
  try {
    plans.value = await api<HostPlan[]>(`/infra/assets/${props.assetId}/plans`)
    plansFailed.value = false
  } catch (e) {
    // 403: this person may not see the server's work, so there is nothing to say about it.
    const x = e as { statusCode?: number; status?: number }
    plansFailed.value = (x.statusCode ?? x.status) !== 403
  }
}
async function load() {
  if (timer) clearTimeout(timer)
  try {
    const [list] = await Promise.all([api<InfraChangeView[]>(props.assetId ? `/infra/assets/${props.assetId}/changes` : `/projects/${props.projectId}/infra-changes`), loadPlans()])
    changes.value = list
    loadError.value = null
    if (list.some((c) => changeLive(c.state)) || plans.value.some((p) => planLive(p.status as never))) timer = setTimeout(load, 15_000)
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)
onBeforeUnmount(() => timer && clearTimeout(timer))
defineExpose({ load })

type Row = { id: string; at: string; change?: InfraChangeView; plan?: HostPlan }
const rows = computed<Row[]>(() =>
  [...(changes.value ?? []).map((change) => ({ id: change.id, at: change.createdAt, change })), ...plans.value.map((plan) => ({ id: plan.id, at: plan.createdAt, plan }))].sort((a, b) => b.at.localeCompare(a.at)),
)

function replace(v: InfraChangeView) {
  changes.value = (changes.value ?? []).map((c) => (c.id === v.id ? v : c))
}
function revised(v: InfraChangeView) {
  void load()
  return v
}
</script>

<template>
  <div data-testid="infra-change-history">
    <ErrorState v-if="loadError && !changes" :error="loadError" @retry="load" />
    <SkeletonList v-else-if="!changes" :rows="2" quiet />
    <template v-else>
      <v-alert v-if="plansFailed" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="infra-plans-failed">{{ t('infra.request.plansFailed') }}</v-alert>
      <div v-if="rows.length" class="d-flex flex-column ga-3">
        <template v-for="r in rows" :key="r.id">
          <InfraChangeCard v-if="r.change" :change="r.change" compact @changed="replace" @revised="revised" />
          <v-card v-else-if="r.plan" class="pa-4 text-body-2" data-testid="infra-history-plan">
            <div class="text-caption text-medium-emphasis mb-1">{{ t('infra.ops.list.title') }}</div>
            <InfraServerPlanRow :plan="r.plan" :asset-id="assetId!" />
          </v-card>
        </template>
      </div>
      <slot v-else-if="!plansFailed" name="empty">
        <EmptyState icon="mdi-history" data-testid="infra-changes-empty" :title="t('infra.changes.history.empty')" :text="t(canRequest ? 'infra.changes.history.emptyHint' : 'infra.changes.history.emptyReader')" />
      </slot>
    </template>
  </div>
</template>
