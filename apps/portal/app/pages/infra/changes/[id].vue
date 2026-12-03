<script setup lang="ts">
import type { InfraChangeView } from '@yoda/shared'
import { changeLive } from '~/utils/infraChanges'

/** One infra change (infra assets §6.4): its plan card, with the plan run's task linked. Polls while it moves. */
const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const api = useApi()
const id = computed(() => route.params.id as string)
const change = ref<InfraChangeView | null>(null)
const loadError = ref<unknown>(null)
let timer: ReturnType<typeof setTimeout> | null = null
useBreadcrumb(() => (change.value ? [{ label: t('infra.changes.card.title') }] : []))

async function load() {
  if (timer) clearTimeout(timer)
  try {
    change.value = await api<InfraChangeView>(`/infra-changes/${id.value}`)
    loadError.value = null
    if (changeLive(change.value.state)) timer = setTimeout(load, 10_000)
  } catch (e) {
    loadError.value = e
  }
}
watch(id, load, { immediate: true })
onBeforeUnmount(() => timer && clearTimeout(timer))
</script>

<template>
  <div>
    <ErrorState v-if="loadError && !change" :error="loadError" @retry="load" />
    <SkeletonDetail v-else-if="!change" />
    <template v-else>
      <PageHeader :title="change.plan?.summary ?? change.goal">
        <template #context>
          <NuxtLink :to="`/projects/${change.projectId}?tab=infra`">{{ change.projectName }}</NuxtLink>
          <span>{{ t(`infra.env.${change.environment}`) }}</span>
          <span v-if="change.requestedBy">{{ t('infra.changes.page.by', { name: change.requestedBy.name }) }}</span>
        </template>
      </PageHeader>
      <InfraChangeCard :change="change" @changed="(v) => (change = v)" @revised="(v) => router.push(`/infra/changes/${v.id}`)" />
      <p v-if="change.agentTaskId" class="text-caption text-medium-emphasis mt-3">{{ t('infra.changes.page.task') }}</p>
    </template>
  </div>
</template>
