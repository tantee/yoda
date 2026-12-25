<script setup lang="ts">
import { diskItems, type DiskFacts, type DiskItem, type SshJobView } from '@yoda/shared'
import { diskSize } from '~/utils/infraDisk'
import { jobDone } from '~/utils/infraSsh'

/**
 * What takes the space on a server (1.127.0), on the Disks tab of Server access: per file system the largest things
 * first, nothing counted twice, then Docker, logs, the apt cache and kernels. Read only: nothing here deletes.
 */
const props = defineProps<{ facts: DiskFacts | null; observedAt: string | null; canRun: boolean; busy: boolean; jobIds: string[]; refused?: string }>()
defineEmits<{ run: [] }>()
const { t, te } = useI18n()
const { dateTime, relative } = useDateFormat()
const api = useApi()

const FIRST = 8
const all = ref<Record<string, boolean>>({})
const disks = computed(() => {
  const f = props.facts
  if (!f) return []
  return f.filesystems
    .filter((x) => x.state !== 'small')
    .sort((a, b) => b.usePercent - a.usePercent)
    .map((x) => ({ ...x, items: diskItems(f, x.target) }))
})
const shown = (d: { target: string; items: DiskItem[] }) => (all.value[d.target] ? d.items : d.items.slice(0, FIRST))
const label = (i: DiskItem) => (i.kind === 'folder' ? i.path : i.kind === 'rest' ? (i.path === '/' ? t('infra.disk.item.restRoot') : t('infra.disk.item.rest', { path: i.path })) : t(`infra.disk.item.${i.kind}`))
const unfinished = computed(() => disks.value.some((d) => d.state === 'timed_out'))
const unusedImages = computed(() => (props.facts?.docker.imageList ?? []).filter((x) => x.containers === 0))
const oldKernels = computed(() => (props.facts?.kernels.list ?? []).filter((k) => !k.running && !k.newest))

// The run this page started: progress, and why it gave nothing.
const jobs = ref<SshJobView[]>([])
let timer: ReturnType<typeof setTimeout> | null = null
let stopped = false
async function poll() {
  if (timer) clearTimeout(timer)
  const ids = props.jobIds
  const got = await Promise.all(ids.map((id) => api<SshJobView>(`/infra/ssh-jobs/${id}`).catch(() => null)))
  if (stopped || ids !== props.jobIds) return
  jobs.value = got.filter((j): j is SshJobView => !!j)
  if (jobs.value.length < ids.length || jobs.value.some((j) => !jobDone(j))) timer = setTimeout(poll, 3000)
}
watch(() => props.jobIds, (ids) => {
  jobs.value = []
  if (ids.length) void poll()
}, { immediate: true })
onBeforeUnmount(() => {
  stopped = true
  if (timer) clearTimeout(timer)
})
const running = computed(() => props.jobIds.length > 0 && (!jobs.value.length || jobs.value.some((j) => !jobDone(j))))
const waiting = computed(() => jobs.value.some((j) => j.status === 'queued'))
const problem = computed(() => {
  if (props.refused) return props.refused
  if (running.value) return ''
  const j = jobs.value.find((x) => x.status === 'failed' || x.status === 'cancelled')
  const set = jobs.value.flatMap((x) => x.hosts.flatMap((h) => h.failedSets ?? [])).find((x) => x.set === 'disk')
  if (set) return t(set.error === 'timed out' ? 'infra.disk.failed.time' : set.error === 'sudo refused' ? 'infra.disk.failed.sudo' : 'infra.disk.failed.other')
  if (!j) return ''
  const outcome = j.hosts.find((h) => h.outcome && h.outcome !== 'ok')?.outcome
  if (outcome) return t('infra.disk.failed.reach', { why: t(`infra.ssh.outcome.${outcome}`) })
  return j.error && te(`infra.ssh.jobError.${j.error}`) ? t(`infra.ssh.jobError.${j.error}`) : t('infra.disk.failed.other')
})
</script>

<template>
  <section aria-labelledby="disk-use-title" data-testid="infra-disk-use">
    <div class="d-flex flex-wrap align-center ga-2 mb-1">
      <h3 id="disk-use-title" class="text-subtitle-1 font-weight-medium flex-grow-1">{{ t('infra.disk.title') }}</h3>
      <v-btn size="small" variant="tonal" prepend-icon="mdi-harddisk" :disabled="busy || running || !canRun" :loading="running" data-testid="infra-disk-run" @click="$emit('run')">{{ facts ? t('infra.disk.again') : t('infra.disk.look') }}</v-btn>
    </div>
    <p v-if="facts && observedAt" class="text-caption text-medium-emphasis mb-2" :title="dateTime(observedAt)">{{ t('infra.ssh.facts.observed', { when: relative(observedAt) }) }}</p>
    <p v-else-if="!facts" class="text-medium-emphasis">{{ t('infra.disk.intro') }}</p>
    <p v-if="running" class="text-medium-emphasis" role="status">{{ waiting ? t('infra.disk.waiting') : t('infra.disk.running') }}</p>
    <v-alert v-if="problem" type="error" variant="tonal" density="compact" class="mb-3" data-testid="infra-disk-problem">{{ problem }}</v-alert>

    <template v-if="facts">
      <v-alert v-if="unfinished" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="infra-disk-partial">{{ t('infra.disk.partial') }}</v-alert>
      <v-alert v-if="!facts.asRoot" type="warning" variant="tonal" density="compact" class="mb-3">{{ t('infra.disk.noRoot') }}</v-alert>
      <p class="text-medium-emphasis" data-testid="infra-disk-system-only">{{ t('infra.disk.systemOnly') }}</p>

      <p v-if="!facts.filesystems.length" class="text-warning" data-testid="infra-disk-unsupported">{{ t('infra.disk.unreadable') }}</p>
      <div v-for="d in disks" :key="d.target" class="mb-5">
        <h4 class="text-subtitle-2 mb-1">
          <code class="mr-2">{{ d.target }}</code>
          <span class="text-medium-emphasis font-weight-regular">{{ t('infra.disk.usedOf', { used: diskSize(d.usedMb), size: diskSize(d.sizeMb), percent: d.usePercent }) }}</span>
        </h4>
        <p v-if="d.state === 'skipped'" class="text-medium-emphasis mb-0">{{ t('infra.disk.skipped') }}</p>
        <p v-else-if="d.state === 'failed'" class="text-warning mb-0">{{ t('infra.disk.unreadable') }}</p>
        <template v-else>
          <ul class="use">
            <li v-for="i in shown(d)" :key="`${i.kind}${i.path}`">
              <span class="use__name">{{ label(i) }}</span>
              <span class="use__size tabular-nums">{{ diskSize(i.mb) }}</span>
              <span class="use__bar" aria-hidden="true"><span :style="{ width: `${Math.min(100, Math.max(1, i.percent))}%` }" /></span>
              <span v-if="i.kind === 'unread'" class="use__note text-caption text-medium-emphasis">{{ t('infra.disk.unreadHint') }}</span>
            </li>
          </ul>
          <v-btn v-if="d.items.length > FIRST" size="small" variant="text" class="px-0 mt-1" @click="all[d.target] = !all[d.target]">{{ all[d.target] ? t('infra.disk.less') : t('infra.disk.more', { n: d.items.length - FIRST }) }}</v-btn>
        </template>
      </div>
      <p v-if="facts.networkMounts" class="text-medium-emphasis">{{ t('infra.disk.network', { n: facts.networkMounts }) }}</p>

      <h4 class="text-subtitle-2 mb-1">Docker</h4>
      <p v-if="facts.docker.state === 'none'" class="text-medium-emphasis">{{ t('infra.disk.docker.none') }}</p>
      <template v-else>
        <p v-if="facts.docker.state !== 'ok'" class="text-warning">{{ t(facts.docker.state === 'timed_out' ? 'infra.disk.docker.timedOut' : 'infra.disk.docker.failed') }}</p>
        <dl class="kinds">
          <template v-if="facts.docker.images"><dt>{{ t('infra.disk.docker.images', { n: facts.docker.images.count }) }}</dt><dd><span class="tabular-nums">{{ diskSize(facts.docker.images.mb) }}</span><template v-if="facts.docker.images.reclaimableMb >= 1"> · {{ t('infra.disk.docker.unused', { size: diskSize(facts.docker.images.reclaimableMb) }) }}</template></dd></template>
          <template v-if="facts.docker.volumes"><dt>{{ t('infra.disk.docker.volumes', { n: facts.docker.volumes.count }) }}</dt><dd><span class="tabular-nums">{{ diskSize(facts.docker.volumes.mb) }}</span> · {{ t('infra.disk.docker.volumesKept') }}</dd></template>
          <template v-if="facts.docker.buildCache"><dt>{{ t('infra.disk.docker.buildCache') }}</dt><dd class="tabular-nums">{{ diskSize(facts.docker.buildCache.mb) }}</dd></template>
          <template v-if="facts.docker.containers"><dt>{{ t('infra.disk.docker.containers', { n: facts.docker.containers.count }) }}</dt><dd class="tabular-nums">{{ diskSize(facts.docker.containers.mb) }}</dd></template>
        </dl>
        <details v-if="unusedImages.length" class="mb-2">
          <summary>{{ t('infra.disk.docker.unusedList', { n: unusedImages.length }) }}</summary>
          <ul class="rows"><li v-for="x in unusedImages" :key="x.id + x.name"><span>{{ x.name === '<none>' ? t('infra.disk.docker.noName') : x.name }} <code class="text-caption">{{ x.id.replace('sha256:', '').slice(0, 12) }}</code></span><span class="tabular-nums">{{ diskSize(x.mb) }}</span></li></ul>
        </details>
      </template>

      <h4 class="text-subtitle-2 mt-4 mb-1">{{ t('infra.disk.system') }}</h4>
      <dl class="kinds">
        <dt>{{ t('infra.disk.item.journal') }}</dt><dd class="tabular-nums">{{ facts.logs.journalMb === null ? t('infra.disk.nothing') : diskSize(facts.logs.journalMb) }}</dd>
        <template v-if="facts.logs.state !== 'failed'"><dt>{{ t('infra.disk.logFiles') }}</dt><dd><span class="tabular-nums">{{ diskSize(facts.logs.files.mb) }}</span><template v-if="facts.logs.files.count"> · {{ t('infra.disk.files', { n: facts.logs.files.count }) }}</template></dd></template>
        <template v-if="facts.logs.containers.count"><dt>{{ t('infra.disk.containerLogs') }}</dt><dd class="tabular-nums">{{ diskSize(facts.logs.containers.mb) }}</dd></template>
        <dt>{{ t('infra.disk.item.apt') }}</dt><dd class="tabular-nums">{{ facts.apt.state === 'not_supported' ? t('infra.disk.notSupported') : diskSize(facts.apt.cacheMb ?? 0) }}</dd>
        <dt>{{ t('infra.disk.kernels') }}</dt>
        <dd>{{ facts.kernels.state === 'not_supported' ? t('infra.disk.notSupported') : !facts.kernels.list.length ? t('infra.disk.nothing') : oldKernels.length ? t('infra.disk.oldKernels', { n: oldKernels.length, size: diskSize(oldKernels.reduce((a, k) => a + k.mb, 0)) }) : t('infra.disk.noOldKernels') }}</dd>
      </dl>
      <p v-if="facts.logs.state !== 'ok'" class="text-warning">{{ t(facts.logs.state === 'failed' ? 'infra.disk.logsFailed' : facts.logs.state === 'partial' ? 'infra.disk.logsCut' : 'infra.disk.logsPartial') }}</p>
      <details v-if="facts.kernels.list.length" class="mb-2">
        <summary>{{ t('infra.disk.kernelList') }}</summary>
        <ul class="rows"><li v-for="k in facts.kernels.list" :key="k.release"><span>{{ k.release }}<span v-if="k.running" class="text-medium-emphasis"> · {{ t('infra.disk.kernelRunning') }}</span><span v-if="k.newest" class="text-medium-emphasis"> · {{ t('infra.disk.kernelNewest') }}</span></span><span class="tabular-nums">{{ diskSize(k.mb) }}</span></li></ul>
      </details>
      <p class="text-medium-emphasis mt-3 mb-0">{{ t('infra.disk.readOnly') }}</p>
    </template>
  </section>
</template>

<style scoped>
.use, .rows { list-style: none; margin: 0; padding: 0; }
.use li { display: grid; grid-template-columns: minmax(0, 1fr) max-content; gap: 2px 16px; padding: 6px 0; }
.use__name { overflow-wrap: anywhere; }
.use__bar, .use__note { grid-column: 1 / -1; }
.use__bar { height: 4px; border-radius: 2px; background: rgba(var(--v-theme-on-surface), 0.08); overflow: hidden; }
.use__bar > span { display: block; height: 100%; border-radius: 2px; background: rgb(var(--v-theme-primary)); }
.kinds { display: grid; grid-template-columns: minmax(120px, max-content) minmax(0, 1fr); gap: 6px 16px; margin: 0 0 8px; }
.kinds dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.kinds dd { margin: 0; }
details > summary { cursor: pointer; padding: 4px 0; }
.rows li { display: flex; justify-content: space-between; gap: 16px; padding: 3px 0; }
.rows li > span:first-child { min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 599px) { .kinds { grid-template-columns: minmax(0, 1fr); gap: 0; } .kinds dd { margin-bottom: 8px; } }
</style>
