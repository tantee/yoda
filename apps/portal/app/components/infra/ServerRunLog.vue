<script setup lang="ts">
import CopyBox from '~/components/infra/CopyBox.vue'
import { dryRunLogDigest, type InfraSshMe, type RunLogEntry } from '@yoda/shared'
import { stepStatusColor } from '~/utils/infraOps'

/**
 * The per-host log of a run or a dry run (server operations phase 2, 1.103.0, O11): every step the runner ran, the
 * command as it rendered it, its output and any file diff. The runner masked all of it before it left the site
 * (credential values, lines that look like a secret), and core checked again; nothing here unmasks anything.
 */
const props = withDefaults(defineProps<{ url: string; assetId?: string | null; live?: boolean }>(), { assetId: null, live: false })
/** `loaded`: the log is in front of the person, with the digest of its rows (the plan page sends it with an approval). */
const emit = defineEmits<{ loaded: [digest: string, entries: RunLogEntry[]] }>()
const { t } = useI18n()
const { dateTime } = useDateFormat()
const api = useApi()
const entries = ref<RunLogEntry[] | null>(null)
const loadError = ref<unknown>(null)
const open = ref<number[]>([])
let timer: ReturnType<typeof setTimeout> | null = null
let stopped = false

async function load() {
  if (timer) clearTimeout(timer)
  try {
    entries.value = await api<RunLogEntry[]>(props.url, { query: props.assetId ? { assetId: props.assetId } : {} })
    loadError.value = null
    const rows = entries.value
    emit('loaded', await dryRunLogDigest(rows), rows)
  } catch (e) {
    loadError.value = e
  }
  if (!stopped && props.live) timer = setTimeout(load, 5000)
}
onMounted(load)
watch(() => props.live, (v, was) => {
  // One last read when the run ends, for its final steps.
  if (was && !v) void load()
  else if (v) void load()
})
onBeforeUnmount(() => {
  stopped = true
  if (timer) clearTimeout(timer)
})

/** Vault managers and admins may hide a row for good (a secret the masking missed; review of #210, B3). */
const sshMe = ref<InfraSshMe | null>(null)
onMounted(async () => {
  sshMe.value = await api<InfraSshMe>('/infra/ssh/me').catch(() => null)
})
const redactSeq = ref<number | null>(null)
const redactBusy = ref(false)
const redactError = ref('')
async function redact() {
  if (redactSeq.value === null) return
  redactBusy.value = true
  redactError.value = ''
  try {
    await api(`/infra/ops/steps/${redactSeq.value}/redact`, { method: 'POST' })
    redactSeq.value = null
    await load()
  } catch {
    redactError.value = t('infra.ops.log.redactFailed')
  } finally {
    redactBusy.value = false
  }
}

/** Lines of a diff hidden as secrets: the step's content above shows them in full. */
const hiddenLines = (diff: string) => diff.split('\n').filter((l) => l.includes('[hidden')).length

/** What a run left where it was, and why (1.128.0). */
const stayed = computed(() => (entries.value ?? []).filter((e) => e.phase === 'run').flatMap((e) => (e.space?.skipped ?? []).map((x) => ({ ...x, key: `${e.seq}:${x.item}` }))))

const hosts = computed(() => {
  const out = new Map<string, { name: string; entries: RunLogEntry[] }>()
  for (const e of entries.value ?? []) {
    if (!out.has(e.assetId)) out.set(e.assetId, { name: e.hostName, entries: [] })
    out.get(e.assetId)!.entries.push(e)
  }
  return [...out.entries()].map(([assetId, v]) => ({ assetId, ...v }))
})
</script>

<template>
  <div data-testid="server-run-log">
    <ErrorState v-if="loadError && !entries" :error="loadError" @retry="load" />
    <SkeletonList v-else-if="!entries" :rows="2" quiet />
    <p v-else-if="!entries.length" class="text-medium-emphasis">{{ t('infra.ops.log.none') }}</p>
    <v-card v-if="stayed.length" class="mb-3 pa-4" data-testid="server-run-log-stayed">
      <h3 class="text-subtitle-1 mb-1">{{ t('infra.ops.remove.stayed') }}</h3>
      <ul class="stayed"><li v-for="x in stayed" :key="x.key"><code>{{ x.item }}</code> · {{ t(`infra.ops.remove.skip.${x.why}`) }}</li></ul>
    </v-card>
    <v-card v-for="h in hosts" :key="h.assetId" class="mb-3">
      <v-card-title class="text-subtitle-1">
        <NuxtLink :to="`/infra/assets/${h.assetId}?tab=server`">{{ h.name }}</NuxtLink>
      </v-card-title>
      <v-expansion-panels v-model="open" multiple variant="accordion">
        <v-expansion-panel v-for="e in h.entries" :key="e.seq" :value="e.seq">
          <v-expansion-panel-title>
            <div class="d-flex align-center flex-wrap ga-2">
              <v-chip size="x-small" variant="outlined">{{ t(`infra.ops.phase.${e.phase}`) }}</v-chip>
              <code>{{ e.stepId }}</code>
              <span class="text-caption text-medium-emphasis">{{ e.kind }}</span>
              <v-chip size="x-small" :color="stepStatusColor(e.status)" variant="tonal">{{ t(`infra.ops.stepStatus.${e.status}`) }}</v-chip>
              <span v-if="e.note" class="text-caption">{{ e.note }}</span>
              <v-chip v-if="e.redacted" size="x-small" variant="outlined" data-testid="server-run-log-redacted">{{ t('infra.ops.log.redacted') }}</v-chip>
              <span class="text-caption text-medium-emphasis tabular-nums">{{ dateTime(e.startedAt) }}</span>
            </div>
          </v-expansion-panel-title>
          <v-expansion-panel-text>
            <div class="text-caption text-medium-emphasis">{{ t('infra.ops.log.command') }}<template v-if="e.exitCode !== null"> · {{ t('infra.ops.log.exit', { code: e.exitCode }) }}</template></div>
            <CopyBox :text="e.command" testid="server-run-log-command" :max-height="420" />
            <template v-if="e.diff">
              <div class="text-caption text-medium-emphasis mt-2">
                {{ t('infra.ops.log.diff') }}
                <span v-if="hiddenLines(e.diff)" class="text-warning" data-testid="server-run-log-hidden">· {{ t('infra.ops.log.hiddenLines', { n: hiddenLines(e.diff) }) }}</span>
              </div>
              <pre class="log-block"><span v-for="(line, i) in e.diff.split('\n')" :key="i" :class="line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : ''">{{ line }}
</span></pre>
            </template>
            <div class="text-caption text-medium-emphasis mt-2">{{ t('infra.ops.log.output') }}</div>
            <pre class="log-block">{{ e.output || t('infra.ops.log.noOutput') }}</pre>
            <v-btn v-if="sshMe?.canManage && !e.redacted" size="x-small" variant="text" color="error" class="mt-1" prepend-icon="mdi-eye-off-outline" data-testid="server-run-log-redact" @click="redactSeq = e.seq">{{ t('infra.ops.log.redact') }}</v-btn>
          </v-expansion-panel-text>
        </v-expansion-panel>
      </v-expansion-panels>
    </v-card>
    <AppDialog :model-value="redactSeq !== null" :title="t('infra.ops.log.redact')" size="form" :busy="redactBusy" @update:model-value="(v: boolean) => !v && (redactSeq = null)">
      <p>{{ t('infra.ops.log.redactConfirm') }}</p>
      <v-alert v-if="redactError" type="error" variant="tonal" density="compact">{{ redactError }}</v-alert>
      <template #actions>
        <v-btn variant="text" @click="redactSeq = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="error" :loading="redactBusy" data-testid="server-run-log-redact-confirm" @click="redact">{{ t('infra.ops.log.redact') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>

<style scoped>
.stayed { list-style: none; margin: 0; padding: 0; overflow-wrap: anywhere; }
.log-block { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem; white-space: pre-wrap; word-break: break-all; background: rgba(var(--v-theme-on-surface), 0.04); padding: 8px; border-radius: 4px; max-height: 420px; overflow: auto; margin: 2px 0 0; }
.add { color: rgb(var(--v-theme-success)); }
.del { color: rgb(var(--v-theme-error)); }
</style>
