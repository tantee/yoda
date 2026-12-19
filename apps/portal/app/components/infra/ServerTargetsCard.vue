<script setup lang="ts">
import type { ServerTarget } from '@yoda/shared'

/**
 * The chat's server target card (find_servers, 1.101.0): the hosts the AI found, each ready for a fact run or why not.
 * The list is loaded by id, so a person sees only the hosts they may see.
 */
const props = defineProps<{ assetIds: string[]; label: string }>()
const { t } = useI18n()
const api = useApi()
const servers = ref<ServerTarget[] | null>(null)
const failed = ref(false)
onMounted(async () => {
  try {
    servers.value = await api<ServerTarget[]>('/infra/servers', { query: { ids: props.assetIds.join(',') } })
  } catch {
    failed.value = true
  }
})
</script>

<template>
  <div class="action-card__row align-start" data-testid="server-targets-card">
    <span class="action-card__icon action-card__icon--info"><v-icon icon="mdi-server-network" size="18" aria-hidden="true" /></span>
    <div class="action-card__main">
      <div class="action-card__title">{{ label }}</div>
      <div v-if="failed" class="text-caption text-error">{{ t('infra.ssh.card.loadFailed') }}</div>
      <v-progress-linear v-else-if="!servers" indeterminate class="my-2" />
      <ul v-else class="target-list">
        <li v-for="s in servers" :key="s.assetId">
          <NuxtLink :to="`/infra/assets/${s.assetId}?tab=server`">{{ s.name }}</NuxtLink>
          <span class="text-caption text-medium-emphasis"> · {{ t(`infra.env.${s.environment}`, s.environment) }}<template v-if="s.siteName"> · {{ s.siteName }}</template></span>
          <v-chip v-if="s.ready" size="x-small" color="success" variant="tonal" class="ml-1">{{ t('infra.ssh.ready') }}</v-chip>
          <v-chip v-for="b in s.blockers" v-else :key="b" size="x-small" color="warning" variant="tonal" class="ml-1">{{ t(`infra.ssh.blocker.${b}`, b) }}</v-chip>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.target-list { list-style: none; margin: 4px 0 0; padding: 0; }
.target-list li + li { margin-top: 4px; }
</style>
