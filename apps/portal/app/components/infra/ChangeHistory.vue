<script setup lang="ts">
import type { InfraChangeView } from '@yoda/shared'
import { changeLive } from '~/utils/infraChanges'

/**
 * ประวัติการเปลี่ยนแปลง (infra assets §10): the changes of a project or of one asset, newest first, each as a compact
 * plan card. Polls while a change is still moving.
 */
const props = defineProps<{ projectId?: string; assetId?: string }>()
const { t } = useI18n()
const api = useApi()
const changes = ref<InfraChangeView[] | null>(null)
const loadError = ref<unknown>(null)
let timer: ReturnType<typeof setTimeout> | null = null

async function load() {
  if (timer) clearTimeout(timer)
  try {
    changes.value = await api<InfraChangeView[]>(props.assetId ? `/infra/assets/${props.assetId}/changes` : `/projects/${props.projectId}/infra-changes`)
    loadError.value = null
    if (changes.value.some((c) => changeLive(c.state))) timer = setTimeout(load, 15_000)
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)
onBeforeUnmount(() => timer && clearTimeout(timer))
defineExpose({ load })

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
    <EmptyState v-else-if="!changes.length" icon="mdi-history" data-testid="infra-changes-empty" :title="t('infra.changes.history.empty')" :text="t('infra.changes.history.emptyHint')" />
    <div v-else class="d-flex flex-column ga-3">
      <InfraChangeCard v-for="c in changes" :key="c.id" :change="c" compact @changed="replace" @revised="revised" />
    </div>
  </div>
</template>
