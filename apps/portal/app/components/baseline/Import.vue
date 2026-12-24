<script setup lang="ts">
import type { Project, SetupScan } from '@yoda/shared'
import BaselineScanAllowSteps from './ScanAllowSteps.vue'
import { advisedPicks, bytes, pickable, scanGroups } from '~/utils/agent-baseline'

/**
 * 1.83.0: นำเข้าจากเครื่อง runner (design 2.2, D6). The admin asks a runner for the list of its host's Claude Code setup
 * (names, sources and sizes; never a secret). The runner answers only when its config allows it (allowSetupScan). The
 * admin picks: core fetches what has a public source itself, the runner uploads the picked text, which is filtered
 * again; text becomes org items (drafts until published), memory files become drafts to review. The page says how to
 * allow scans on the runner's machine, before a scan and when one is refused.
 */
const emit = defineEmits<{ imported: [] }>()
const { t } = useI18n()
const api = useApi()
const runners = ref<{ id: string; name: string; lastSeenAt: string | null }[]>([])
const projects = ref<Project[]>([])
const runnerId = ref<string | null>(null)
const scan = ref<SetupScan | null>(null)
const picks = ref<string[]>([])
const memoryProjectId = ref<string | null>(null)
const busy = ref(false)
const error = ref('')
/** A scan's picks may bring code onto every runner: they need a recent sign-in. */
const reauth = ref(false)
let timer: ReturnType<typeof setTimeout> | null = null

onMounted(async () => {
  runners.value = await api<typeof runners.value>('/agent-baseline/runners').catch(() => [])
  projects.value = (await api<Project[]>('/projects').catch(() => [])).filter(p => p.status === 'active')
  const recent = await api<SetupScan[]>('/agent-baseline/scans').catch(() => [])
  if (recent[0] && recent[0].state !== 'done') follow(recent[0])
})
onBeforeUnmount(() => timer && clearTimeout(timer))

function follow(s: SetupScan) {
  const first = !scan.value || scan.value.id !== s.id || scan.value.state !== s.state
  scan.value = s
  if (first && s.state === 'listed') picks.value = advisedPicks(s.items)
  if (timer) clearTimeout(timer)
  if (s.state === 'requested' || s.state === 'fetching') {
    timer = setTimeout(async () => {
      const next = await api<SetupScan>(`/agent-baseline/scans/${s.id}`).catch(() => null)
      if (next) follow(next)
      if (next?.state === 'done') emit('imported')
    }, 3000)
  }
}

async function start(id: string | null) {
  if (!id) return
  busy.value = true
  error.value = ''
  try {
    follow(await api<SetupScan>('/agent-baseline/scans', { method: 'POST', body: { runnerId: id } }))
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

async function importPicks() {
  if (!scan.value || !picks.value.length) return
  busy.value = true
  error.value = ''
  try {
    const s = await api<SetupScan>(`/agent-baseline/scans/${scan.value.id}/picks`, { method: 'POST', body: { picks: picks.value, memoryProjectId: memoryProjectId.value } })
    follow(s)
    if (s.state === 'done') emit('imported')
  } catch (e) {
    if ((e as { data?: { error?: string } }).data?.error === 'reauth_required') reauth.value = true
    else error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
/** Before a scan, and while one waits; a refusal shows the same steps, and a list means the runner allows it. */
const showAllowHelp = computed(() => !scan.value || !['refused', 'listed', 'fetching'].includes(scan.value.state))
const groups = computed(() => (scan.value ? scanGroups(scan.value.items) : []))
const pickedMemory = computed(() => !!scan.value?.items.some((i) => i.kind === 'memory' && picks.value.includes(i.key)))
</script>

<template>
  <div data-testid="baseline-import">
    <p class="text-body-2 text-medium-emphasis mb-3">{{ t('baseline.import.intro') }}</p>
    <v-alert v-if="showAllowHelp" type="info" variant="tonal" density="compact" class="mb-3 text-body-2" :title="t('baseline.import.allow.title')" data-testid="baseline-import-help">
      <BaselineScanAllowSteps />
    </v-alert>
    <div class="d-flex flex-wrap align-center ga-2 mb-3">
      <v-select v-model="runnerId" :items="runners.map((r) => ({ value: r.id, title: r.name }))" :label="t('baseline.import.runner')" hide-details style="max-width: 320px" data-testid="baseline-import-runner" />
      <v-btn color="primary" :disabled="!runnerId" :loading="busy" prepend-icon="mdi-magnify-scan" data-testid="baseline-import-scan" @click="start(runnerId)">{{ t('baseline.import.scan') }}</v-btn>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
    <template v-if="scan">
      <v-alert v-if="scan.state === 'requested'" type="info" variant="tonal" density="compact" class="mb-3" data-testid="baseline-import-waiting">{{ t('baseline.import.waiting', { name: scan.runnerName }) }}</v-alert>
      <v-alert v-else-if="scan.state === 'refused'" type="warning" variant="tonal" density="compact" class="mb-3 text-body-2" :title="t('baseline.import.refused', { name: scan.runnerName })" data-testid="baseline-import-refused">
        <p class="mb-2">{{ t('baseline.import.refusedWhy') }}</p>
        <BaselineScanAllowSteps />
        <v-btn class="mt-3" color="primary" size="small" :loading="busy" prepend-icon="mdi-refresh" data-testid="baseline-import-retry" @click="start(scan.runnerId)">{{ t('baseline.import.retry', { name: scan.runnerName }) }}</v-btn>
      </v-alert>
      <v-alert v-else-if="scan.state === 'failed'" type="error" variant="tonal" density="compact" class="mb-3">{{ scan.error }}</v-alert>
      <v-alert v-else-if="scan.state === 'fetching'" type="info" variant="tonal" density="compact" class="mb-3">{{ t('baseline.import.fetching', { name: scan.runnerName }) }}</v-alert>
      <v-alert v-else-if="scan.state === 'done' && scan.result" type="success" variant="tonal" density="compact" class="mb-3" data-testid="baseline-import-done">
        {{ t('baseline.import.done', { items: scan.result.items, memory: scan.result.memoryDrafts }) }}
        <div v-if="scan.result.items" class="text-caption" data-testid="baseline-import-off">{{ t('baseline.import.landOff') }}</div>
        <div v-for="r in scan.result.refused" :key="r.key" class="text-caption">{{ r.key }}: {{ r.why }}</div>
      </v-alert>
      <template v-if="scan.state === 'listed'">
        <div v-for="g in groups" :key="g.kind" class="mb-4">
          <div class="text-subtitle-2 mb-1">{{ t(`baseline.import.kind.${g.kind}`) }}</div>
          <v-checkbox
            v-for="i in g.items"
            :key="i.key"
            v-model="picks"
            :value="i.key"
            :disabled="!pickable(i)"
            hide-details
            density="compact"
            :data-testid="`baseline-import-item-${i.key}`"
          >
            <template #label>
              <span>
                <strong>{{ i.name }}</strong>
                <v-chip size="x-small" class="ml-1" :color="i.advice === 'include' ? 'success' : i.advice === 'credential' ? 'error' : undefined" variant="tonal">{{ t(`baseline.import.advice.${i.advice}`) }}</v-chip>
                <span class="text-caption text-medium-emphasis ml-1">{{ i.source }}<template v-if="i.files"> · {{ i.files }} · {{ bytes(i.bytes) }}</template><template v-if="i.why"> — {{ i.why }}</template></span>
              </span>
            </template>
          </v-checkbox>
        </div>
        <v-select v-if="pickedMemory" v-model="memoryProjectId" :items="[{ value: null, title: t('baseline.import.memoryOrg') }, ...projects.map((p) => ({ value: p.id, title: p.name }))]" :label="t('baseline.import.memoryTo')" class="mb-3" style="max-width: 420px" />
        <v-btn color="primary" :disabled="!picks.length" :loading="busy" data-testid="baseline-import-go" @click="importPicks">{{ t('baseline.import.go', { n: picks.length }) }}</v-btn>
      </template>
    </template>
    <SettingsReauthDialog v-model="reauth" :stash="null" />
  </div>
</template>
