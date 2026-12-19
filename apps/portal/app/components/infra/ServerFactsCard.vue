<script setup lang="ts">
import type { SshJobView } from '@yoda/shared'
import { jobDone, outcomeColor } from '~/utils/infraSsh'

/**
 * The chat's fact run card (gather_server_facts, 1.101.0): each job's progress until the runner reports, then what it
 * found per host and the findings that matter. Read only: nothing here changes a server.
 */
const props = defineProps<{ jobIds: string[] }>()
const { t, locale } = useI18n()
const api = useApi()
const jobs = ref<SshJobView[]>([])
const failed = ref(false)
let timer: ReturnType<typeof setTimeout> | null = null
let stopped = false

async function poll() {
  try {
    jobs.value = await Promise.all(props.jobIds.map((id) => api<SshJobView>(`/infra/ssh-jobs/${id}`)))
    failed.value = false
  } catch {
    failed.value = true
  }
  if (!stopped && (failed.value || jobs.value.some((j) => !jobDone(j)))) timer = setTimeout(poll, failed.value ? 10_000 : 3000)
}
onMounted(poll)
onBeforeUnmount(() => {
  stopped = true
  if (timer) clearTimeout(timer)
})
const L = (l: { th: string; en: string }) => (locale.value === 'th' ? l.th : l.en)
</script>

<template>
  <div class="action-card__row align-start" data-testid="server-facts-card">
    <span class="action-card__icon action-card__icon--info"><v-icon icon="mdi-clipboard-search-outline" size="18" aria-hidden="true" /></span>
    <div class="action-card__main">
      <div class="action-card__title">{{ t('infra.ssh.card.factsTitle') }}</div>
      <div v-if="failed && !jobs.length" class="text-caption text-error">{{ t('infra.ssh.card.loadFailed') }}</div>
      <v-progress-linear v-else-if="!jobs.length" indeterminate class="my-2" />
      <div v-for="j in jobs" :key="j.id" class="mt-1">
        <div class="text-caption text-medium-emphasis">
          {{ t(`infra.ssh.jobStatus.${j.status}`) }}<template v-if="j.siteName"> · {{ j.siteName }}</template><template v-if="j.runnerName"> · {{ j.runnerName }}</template>
        </div>
        <v-progress-linear v-if="!jobDone(j)" indeterminate class="my-1" />
        <ul class="host-list">
          <li v-for="h in j.hosts" :key="h.assetId">
            <NuxtLink :to="`/infra/assets/${h.assetId}?tab=server`">{{ h.name }}</NuxtLink>
            <v-chip v-if="h.outcome" size="x-small" :color="outcomeColor(h.outcome)" variant="tonal" class="ml-1">{{ t(`infra.ssh.outcome.${h.outcome}`) }}</v-chip>
          </li>
        </ul>
        <ul v-if="j.findings.length" class="finding-list">
          <li v-for="(f, i) in j.findings" :key="i" :class="`finding--${f.level}`">{{ L(f) }}</li>
        </ul>
        <div v-if="j.error" class="text-caption text-error">{{ t(`infra.ssh.jobError.${j.error}`, j.error) }}</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.host-list, .finding-list { list-style: none; margin: 4px 0 0; padding: 0; }
.host-list li + li, .finding-list li + li { margin-top: 2px; }
.finding-list { font-size: 0.875rem; }
.finding--alert { color: rgb(var(--v-theme-error)); }
.finding--warn { color: rgb(var(--v-theme-warning)); }
</style>
