<script setup lang="ts">
import type { LookSessionRow } from '@yoda/shared'

/** "Ask the AI" on a server's page (1.127.0): start a look, and the ones before. */
const props = defineProps<{ assetId: string }>()
const { t } = useI18n()
const { relative, dateTime } = useDateFormat()
const api = useApi()
const rows = ref<LookSessionRow[] | null>(null)
onMounted(async () => {
  rows.value = await api<LookSessionRow[]>('/infra/looks', { query: { assetId: props.assetId } }).catch(() => null)
})
</script>

<template>
  <div>
    <InfraServerLookStart :asset-id="assetId" />
    <template v-if="rows?.length">
      <h3 class="text-subtitle-2 mt-5 mb-1">{{ t('infra.look.before') }}</h3>
      <ul class="rows" data-testid="server-look-history">
        <li v-for="r in rows" :key="r.id">
          <NuxtLink :to="`/infra/looks/${r.id}`">{{ r.question }}</NuxtLink>
          <div class="text-caption text-medium-emphasis"><span :title="dateTime(r.startedAt)">{{ relative(r.startedAt) }}</span><template v-if="r.startedByName"> · {{ r.startedByName }}</template> · {{ r.endReason ? t(`infra.look.end.${r.endReason}`) : t(`infra.look.status.${r.status}`) }}</div>
        </li>
      </ul>
    </template>
  </div>
</template>

<style scoped>
.rows { list-style: none; margin: 0; padding: 0; }
.rows li + li { margin-top: 10px; }
.rows a { overflow-wrap: anywhere; }
</style>
