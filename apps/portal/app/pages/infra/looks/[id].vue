<script setup lang="ts">
import type { LookSessionView } from '@yoda/shared'
import { errorKey } from '~/utils/errors'

/**
 * One looking session (1.127.0): the question, the AI's answer with links to the steps it rests on, and every step with its
 * output as it came. Everything a server or the AI wrote is shown as plain text.
 */
definePageMeta({ crumbs: [{ key: 'nav.infra', to: '/infra' }, { key: 'infra.look.title' }] })
const { t } = useI18n()
const { dateTime } = useDateFormat()
const api = useApi()
const route = useRoute()
const id = route.params.id as string
const s = ref<LookSessionView | null>(null)
const failure = ref<unknown>(null)
const busy = ref(false)
const error = ref('')
const deleting = ref(false)
const open = ref<Record<number, boolean>>({})
let timer: ReturnType<typeof setTimeout> | null = null
let gone = false

async function load() {
  if (timer) clearTimeout(timer)
  try {
    s.value = await api<LookSessionView>(`/infra/looks/${id}`)
    failure.value = null
  } catch (e) {
    failure.value = e
  }
  if (!gone && (s.value?.status !== 'ended' || s.value.proposal?.status === 'running')) timer = setTimeout(load, failure.value ? 8000 : 2000)
}
/** A plan links to the steps it rests on. */
onMounted(async () => {
  await load()
  const step = Number(/^#step-(\d+)$/.exec(route.hash)?.[1])
  if (step) goTo(step)
})
onBeforeUnmount(() => {
  gone = true
  if (timer) clearTimeout(timer)
})

async function act(fn: () => Promise<LookSessionView>) {
  busy.value = true
  error.value = ''
  try {
    s.value = await fn()
    deleting.value = false
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
const stop = () => act(() => api<LookSessionView>(`/infra/looks/${id}/stop`, { method: 'POST' }))
const remove = () => act(() => api<LookSessionView>(`/infra/looks/${id}/outputs`, { method: 'DELETE' }))

const FEW = 12
const lines = (text: string) => text.replace(/\n+$/, '').split('\n')
const shown = (i: { seq: number; output: string | null }) => {
  const all = lines(i.output ?? '')
  return open.value[i.seq] ? all.join('\n') : all.slice(0, FEW).join('\n')
}
function goTo(step: number) {
  open.value[step] = true
  void nextTick(() => {
    const el = document.getElementById(`step-${step}`)
    el?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    el?.focus({ preventScroll: true })
  })
}
const live = computed(() => !!s.value && s.value.status !== 'ended')
const doing = computed(() => {
  if (!s.value) return ''
  if (s.value.status === 'waiting') return t('infra.look.status.waiting')
  if (!s.value.sandbox) return t('infra.look.preparing')
  const i = s.value.items.at(-1)
  return i && (i.status === 'queued' || i.status === 'running') ? t('infra.look.reading', { n: i.seq }) : t('infra.look.thinking')
})
const noCommands = computed(() => {
  const b = s.value?.sandbox
  return b && b.state !== 'ok' && b.state !== 'off' ? t(`infra.look.sandbox.${b.state}`, { version: b.systemd ?? '—' }) : ''
})
const ended = computed(() => (s.value?.endReason && s.value.endReason !== 'done' ? t(`infra.look.end.${s.value.endReason}`) : ''))
const detail = computed(() => {
  const d = s.value?.endDetail
  return s.value?.endReason === 'access_changed' && d ? t(`infra.look.changed.${d}`, t('infra.look.changed.other')) : ''
})
</script>

<template>
  <div class="look">
    <PageHeader :title="t('infra.look.title')">
      <template v-if="s" #context><NuxtLink :to="`/infra/assets/${s.assetId}?tab=server`">{{ s.assetName }}</NuxtLink></template>
      <template v-if="s?.canStop" #actions><v-btn color="error" variant="tonal" prepend-icon="mdi-stop" :loading="busy" data-testid="look-stop" @click="stop">{{ t('infra.look.stop') }}</v-btn></template>
    </PageHeader>
    <ErrorState v-if="failure && !s" :error="failure" @retry="load" />
    <SkeletonList v-else-if="!s" :rows="4" />
    <template v-else>
      <v-card class="pa-4 mb-4">
        <p class="text-body-1 font-weight-medium plain mb-1" data-testid="look-question">{{ s.question }}</p>
        <p class="text-caption text-medium-emphasis mb-0">{{ [s.startedByName, dateTime(s.startedAt), t(s.scope.appLogs ? 'infra.look.withLogs' : 'infra.look.withoutLogs'), t(s.scope.names ? 'infra.look.withNames' : 'infra.look.withoutNames')].filter(Boolean).join(' · ') }}</p>
        <div v-if="live" class="d-flex align-center ga-2 mt-3" role="status" data-testid="look-doing"><v-progress-circular indeterminate size="18" width="2" /><span>{{ doing }}</span></div>
        <v-alert v-if="ended" :type="s.endReason === 'stopped' ? 'info' : 'warning'" variant="tonal" density="compact" class="mt-3" data-testid="look-ended"><span>{{ ended }}</span> <span v-if="detail">{{ detail }}</span></v-alert>
        <v-alert v-if="noCommands" type="info" variant="tonal" density="compact" class="mt-3" data-testid="look-no-commands">{{ noCommands }}</v-alert>
        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3">{{ error }}</v-alert>
      </v-card>

      <v-card v-if="s.finding" class="pa-4 mb-4" data-testid="look-finding">
        <h2 class="text-h6 mb-2">{{ t('infra.look.found') }}</h2>
        <p class="plain">{{ s.finding.cause }}</p>
        <template v-if="s.finding.evidence.length">
          <h3 class="text-subtitle-2 mb-1">{{ t('infra.look.evidence') }}</h3>
          <ul class="evidence mb-4">
            <li v-for="(e, n) in s.finding.evidence" :key="n"><span class="plain">{{ e.shows }}</span> <a :href="`#step-${e.step}`" @click.prevent="goTo(e.step)">{{ t('infra.look.step', { n: e.step }) }}</a></li>
          </ul>
        </template>
        <p v-else class="text-warning">{{ t('infra.look.noEvidence') }}</p>
        <template v-if="s.finding.notSeen"><h3 class="text-subtitle-2 mb-1">{{ t('infra.look.notSeen') }}</h3><p class="plain">{{ s.finding.notSeen }}</p></template>
        <template v-if="s.finding.next"><h3 class="text-subtitle-2 mb-1">{{ t('infra.look.next') }}</h3><p class="plain">{{ s.finding.next }}</p></template>
        <p class="text-caption text-medium-emphasis mb-0">{{ t('infra.look.byAi') }}</p>
      </v-card>

      <InfraServerLookPropose v-if="s.finding || s.proposal" :look="s" @changed="(v) => ((s = v), load())" />

      <h2 class="text-h6 mb-2">{{ t('infra.look.steps', { n: s.items.length, max: s.maxItems }) }}</h2>
      <p v-if="!s.items.length" class="text-medium-emphasis">{{ t(live ? 'infra.look.noStepsYet' : 'infra.look.noSteps') }}</p>
      <ol class="steps">
        <li v-for="i in s.items" :id="`step-${i.seq}`" :key="i.id" tabindex="-1" data-testid="look-step">
          <v-card class="pa-4">
            <div class="d-flex align-start ga-3">
              <span class="tabular-nums text-medium-emphasis">{{ i.seq }}</span>
              <div class="flex-grow-1 step-main">
                <p v-if="i.why" class="plain mb-1">{{ i.why }}</p>
                <div class="text-caption text-medium-emphasis">{{ t(i.kind === 'command' ? 'infra.look.kind.command' : 'infra.look.kind.reader') }}</div>
                <pre class="cmd">{{ i.text }}</pre>
                <p v-if="i.status !== 'done'" :class="['mb-1 mt-2', i.status === 'queued' || i.status === 'running' ? 'text-medium-emphasis' : 'text-warning']">{{ t(`infra.look.itemStatus.${i.status}`) }}<template v-if="i.status === 'failed' && i.exitCode !== null"> ({{ i.exitCode }})</template></p>
                <template v-if="i.output">
                  <pre class="out" tabindex="0" :aria-label="t('infra.look.outputOf', { n: i.seq })">{{ shown(i) }}</pre>
                  <v-btn v-if="lines(i.output).length > FEW" size="small" variant="text" class="px-0" :aria-expanded="!!open[i.seq]" @click="open[i.seq] = !open[i.seq]">{{ open[i.seq] ? t('infra.look.less') : t('infra.look.more', { n: lines(i.output).length - FEW }) }}</v-btn>
                </template>
                <p v-else-if="i.outputGone" class="text-medium-emphasis mt-2 mb-0">{{ t(`infra.look.gone.${i.outputGone}`) }}</p>
                <p v-else-if="i.status === 'done'" class="text-medium-emphasis mt-2 mb-0">{{ t('infra.look.empty') }}</p>
                <p v-if="i.hiddenLines || i.cut || i.stopped === false" class="text-caption text-medium-emphasis mt-1 mb-0">
                  <span v-if="i.hiddenLines">{{ t('infra.look.hidden', { n: i.hiddenLines }, i.hiddenLines) }} </span><span v-if="i.cut">{{ t('infra.look.cut') }} </span><span v-if="i.stopped === false" class="text-warning">{{ t('infra.look.notStopped') }}</span>
                </p>
              </div>
            </div>
          </v-card>
        </li>
      </ol>
      <p class="text-caption text-medium-emphasis mt-4">{{ t('infra.look.sent', { n: s.sentChars.toLocaleString(), model: s.model ?? '—' }) }}</p>
      <v-btn v-if="s.canDelete" variant="text" color="error" class="px-0" prepend-icon="mdi-delete-outline" data-testid="look-delete" @click="deleting = true">{{ t('infra.look.delete') }}</v-btn>
      <ConfirmDialog v-model="deleting" :title="t('infra.look.deleteTitle')" :text="t('infra.look.deleteText')" :confirm-label="t('common.delete')" destructive :busy="busy" :error="error" @confirm="remove" />
    </template>
  </div>
</template>

<style scoped>
.plain { white-space: pre-wrap; overflow-wrap: anywhere; }
p.plain { margin-bottom: 14px; }
.evidence { padding-left: 20px; }
.evidence li + li { margin-top: 6px; }
.steps { list-style: none; margin: 0; padding: 0; }
.steps li + li { margin-top: 12px; }
.steps li { scroll-margin-top: 80px; }
.step-main { min-width: 0; }
.cmd, .out { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8125rem; line-height: 1.5; margin: 0; }
.cmd { white-space: pre-wrap; overflow-wrap: anywhere; }
.out { overflow-x: auto; max-height: 60vh; margin-top: 8px; padding: 12px; border-radius: 6px; background: rgba(var(--v-theme-on-surface), 0.05); }
</style>
