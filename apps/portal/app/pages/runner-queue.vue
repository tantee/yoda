<script setup lang="ts">
import type { QueueItem, RunnerQueue, WaitReason } from '@yoda/shared'
import { localized } from '~/utils/localized'
import { ageText, capabilityFix, waitReasonLine, waitSummary } from '~/utils/runnerQueue'

/**
 * The runner queue (งานของ runner / คิว, 1.40): runner work waiting or running, why each waits (core computes it with
 * the claim's own rules), and the runners with their version, capabilities and last poll. `?task=<id>` (the "รอคิว"
 * chip of a task card) opens and highlights that row.
 */
const { t, te, locale } = useI18n()
const api = useApi()
const route = useRoute()
const { dateTime, relative } = useDateFormat()

const data = ref<RunnerQueue | null>(null)
/** Runners the viewer may edit: a missing capability on one links to its edit dialog. */
const editable = computed(() => new Set((data.value?.runners ?? []).filter((r) => r.editable).map((r) => r.id)))
const fixOf = (r: WaitReason) => capabilityFix(r, editable.value)
const loadFailure = ref<unknown>(null)
const error = ref('')
const busy = ref<string | null>(null)
const now = ref(new Date())
const filter = ref<'all' | 'waiting' | 'running'>('all')
const search = ref('')
const focus = computed(() => (typeof route.query.task === 'string' ? route.query.task : null))
const opened = ref<string[]>([])

async function load() {
  try {
    data.value = await api<RunnerQueue>('/runner-queue')
    now.value = new Date()
    loadFailure.value = null
  } catch (e) {
    loadFailure.value = e
  }
}

const items = computed(() => {
  const q = search.value.trim().toLowerCase()
  return (data.value?.items ?? []).filter((i) => {
    if (filter.value === 'waiting' && i.state === 'running') return false
    if (filter.value === 'running' && i.state !== 'running') return false
    if (!q) return true
    return [i.projectName, i.goal, kindTitle(i), i.requestedByName ?? '', ...i.repos].some((s) => s.toLowerCase().includes(q))
  })
})
const waiting = computed(() => (data.value?.items ?? []).filter((i) => i.state !== 'running').length)
const running = computed(() => (data.value?.items ?? []).filter((i) => i.state === 'running').length)
const online = computed(() => (data.value?.runners ?? []).filter((r) => r.online))

function kindTitle(i: QueueItem): string {
  if (i.title) return localized(i.title, locale.value)
  if (i.presetTitle) return localized(i.presetTitle, locale.value)
  return te(`agentTasks.presets.${i.presetKey}`) ? t(`agentTasks.presets.${i.presetKey}`) : i.presetKey
}
const stateColor = (i: QueueItem) => (i.state === 'running' ? 'info' : i.reasons[0]?.code === 'ready' ? 'success' : 'warning')
const link = (i: QueueItem) => (i.workItemId ? `/work-items/${i.workItemId}` : i.conversationId ? `/chat?c=${i.conversationId}` : `/projects/${i.projectId}`)

async function act(i: QueueItem, what: 'cancel' | 'requeue') {
  busy.value = `${what}:${i.id}`
  error.value = ''
  try {
    if (what === 'cancel') await api(`/agent-tasks/${i.id}/cancel`, { method: 'POST', body: {} })
    else await api(`/runner-queue/${i.kind}/${i.id}/requeue`, { method: 'POST' })
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = null
  }
}

let timer: ReturnType<typeof setInterval> | null = null
onMounted(async () => {
  await load()
  if (focus.value) {
    opened.value = [focus.value]
    await nextTick()
    document.getElementById(`queue-${focus.value}`)?.scrollIntoView({ block: 'center' })
  }
  timer = setInterval(() => {
    if (!document.hidden) void load()
  }, 30_000)
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})
</script>

<template>
  <div data-testid="runner-queue">
    <PageHeader :title="t('runnerQueue.title')">
      <template #actions>
        <v-btn variant="outlined" prepend-icon="mdi-server-network-outline" to="/runners">{{ t('runnerQueue.manageRunners') }}</v-btn>
        <v-btn variant="text" prepend-icon="mdi-refresh" data-testid="queue-refresh" @click="load">{{ t('runnerQueue.refresh') }}</v-btn>
      </template>
      <template #meta>
        <span>{{ t('runnerQueue.meta', { waiting, running }) }}</span>
        <span v-if="data && !data.all">{{ t('runnerQueue.scopeStaff') }}</span>
      </template>
    </PageHeader>

    <ErrorState v-if="loadFailure && !data" :error="loadFailure" @retry="load" />
    <v-card v-else-if="!data"><SkeletonList :rows="4" /></v-card>
    <template v-else>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4" data-testid="queue-error">{{ error }}</v-alert>

      <v-card class="mb-4" data-testid="queue-runners">
        <div class="card-head">
          <h2>{{ t('runnerQueue.runners') }}</h2>
          <span class="text-body-2 text-medium-emphasis">{{ t('runnerQueue.onlineCount', { n: online.length, total: data.runners.length }) }}</span>
        </div>
        <p v-if="!data.runners.length" class="card-body text-body-2 text-medium-emphasis">{{ t('runnerQueue.noRunners') }}</p>
        <ul v-else class="runner-list">
          <li v-for="r in data.runners" :key="r.id" data-testid="queue-runner" :data-name="r.name">
            <div class="d-flex align-center flex-wrap ga-2">
              <v-icon :icon="r.online ? 'mdi-circle' : 'mdi-circle-outline'" :color="r.online ? 'success' : undefined" size="10" aria-hidden="true" />
              <span class="font-weight-medium">{{ r.name }}</span>
              <span class="text-caption text-medium-emphasis">{{ r.ownerName }} · {{ r.online ? t('runnerQueue.online') : t('runnerQueue.offline') }}<template v-if="r.version"> · v{{ r.version }}</template></span>
              <v-chip v-if="r.paused" size="x-small" color="warning" variant="tonal">{{ t('runnerQueue.paused') }}</v-chip>
              <v-chip v-if="r.mode === 'on-demand'" size="x-small" variant="outlined">{{ t('runners.mode.on-demand') }}</v-chip>
              <span class="text-caption text-medium-emphasis ml-auto tabular-nums">{{ t('runnerQueue.activeRuns', { n: r.activeRuns, max: r.maxConcurrent }) }}</span>
            </div>
            <div class="runner-list__meta text-caption text-medium-emphasis">
              <span>
                {{ t('runnerQueue.capabilities') }}:
                <v-chip v-for="c in r.capabilities" :key="c" size="x-small" variant="outlined" class="mr-1" :color="c === 'agent' ? 'ai' : undefined">{{ t(`runners.capability.${c}`) }}</v-chip>
              </span>
              <span :title="r.lastSeenAt ? dateTime(r.lastSeenAt) : ''">{{ t('runnerQueue.lastSeen') }}: {{ r.lastSeenAt ? relative(r.lastSeenAt) : t('runners.never') }}</span>
              <span :title="r.lastPollAt ? dateTime(r.lastPollAt) : ''">{{ t('runnerQueue.lastPoll') }}: {{ r.lastPollAt ? relative(r.lastPollAt) : t('runnerQueue.notPolled') }}</span>
              <span v-if="r.repos" data-testid="queue-runner-repos">{{ t('runnerQueue.repos') }}: <code v-for="(k, n) in r.repos" :key="k">{{ n ? ', ' : '' }}{{ k }}</code><template v-if="!r.repos.length">{{ t('runnerQueue.none') }}</template></span>
              <span v-if="r.tools?.length">{{ t('runnerQueue.tools') }}: {{ r.tools.join(', ') }}</span>
            </div>
          </li>
        </ul>
      </v-card>

      <v-card>
        <div class="card-head">
          <h2>{{ t('runnerQueue.work') }}</h2>
          <div class="d-flex align-center ga-2 flex-wrap">
            <v-btn-toggle v-model="filter" mandatory density="compact" variant="outlined" divided data-testid="queue-filter">
              <v-btn value="all" size="small">{{ t('runnerQueue.filter.all') }}</v-btn>
              <v-btn value="waiting" size="small">{{ t('runnerQueue.filter.waiting') }}</v-btn>
              <v-btn value="running" size="small">{{ t('runnerQueue.filter.running') }}</v-btn>
            </v-btn-toggle>
            <v-text-field v-model="search" :label="t('runnerQueue.search')" :placeholder="t('runnerQueue.searchPlaceholder')" prepend-inner-icon="mdi-magnify" hide-details clearable class="queue-search" data-testid="queue-search" />
          </div>
        </div>
        <EmptyState v-if="!items.length" icon="mdi-tray-remove" :title="t('runnerQueue.empty')" :text="t('runnerQueue.emptyText')" data-testid="queue-empty" />
        <v-expansion-panels v-else v-model="opened" multiple variant="accordion" flat data-testid="queue-items">
          <v-expansion-panel
            v-for="i in items"
            :id="`queue-${i.id}`"
            :key="i.id"
            :value="i.id"
            :class="{ 'queue-item--focus': i.id === focus }"
            data-testid="queue-item"
            :data-id="i.id"
          >
            <v-expansion-panel-title>
              <div class="queue-item__head">
                <div class="d-flex align-center flex-wrap ga-2">
                  <v-icon :icon="i.kind === 'agent' ? 'mdi-robot-outline' : 'mdi-sitemap-outline'" size="16" aria-hidden="true" />
                  <span class="font-weight-medium">{{ kindTitle(i) }}</span>
                  <v-chip size="x-small" :color="stateColor(i)" variant="tonal" data-testid="queue-state">{{ t(`runnerQueue.state.${i.state}`) }}</v-chip>
                  <span class="text-caption text-medium-emphasis">{{ i.projectName }} · {{ ageText(i.createdAt, now, t) }}</span>
                </div>
                <div class="text-body-2 queue-item__why" data-testid="queue-why">
                  <v-icon :icon="i.state === 'running' ? 'mdi-play-circle-outline' : 'mdi-information-outline'" size="14" aria-hidden="true" />
                  <span v-if="i.state === 'running'">{{ t('runnerQueue.runningOn', { runner: i.runnerName ?? '', since: i.runStartedAt ? relative(i.runStartedAt) : '' }) }}</span>
                  <span v-else>{{ waitSummary(i, t) }}</span>
                </div>
              </div>
            </v-expansion-panel-title>
            <v-expansion-panel-text>
              <dl class="queue-detail text-body-2">
                <template v-if="i.goal">
                  <dt>{{ t('runnerQueue.col.goal') }}</dt>
                  <dd class="queue-detail__goal">{{ i.goal }}</dd>
                </template>
                <dt>{{ t('runnerQueue.col.kind') }}</dt>
                <dd>{{ t(`runnerQueue.kind.${i.kind}`) }} · {{ kindTitle(i) }}</dd>
                <template v-if="i.repos.length">
                  <dt>{{ t('runnerQueue.col.repos') }}</dt>
                  <dd><code v-for="(r, n) in i.repos" :key="r">{{ n ? ', ' : '' }}{{ r }}</code></dd>
                </template>
                <template v-if="i.requestedByName">
                  <dt>{{ t('runnerQueue.col.requestedBy') }}</dt>
                  <dd>{{ i.requestedByName }}</dd>
                </template>
                <dt>{{ t('runnerQueue.col.created') }}</dt>
                <dd :title="dateTime(i.createdAt)">{{ dateTime(i.createdAt) }} ({{ ageText(i.createdAt, now, t) }})</dd>
                <template v-if="i.reasons.length">
                  <dt>{{ t('runnerQueue.col.why') }}</dt>
                  <dd>
                    <ul class="queue-reasons" data-testid="queue-reasons">
                      <li v-for="(r, n) in i.reasons" :key="n" :data-code="r.code">
                        {{ waitReasonLine(r, t) }}
                        <RunnerMinutesNote v-if="r.code === 'minutes_budget'" :project-id="i.projectId" stopped />
                        <NuxtLink v-if="fixOf(r)" :to="fixOf(r)!.to" class="queue-fix" data-testid="queue-fix-capability">
                          <v-icon icon="mdi-toggle-switch-outline" size="14" aria-hidden="true" />{{ t('runnerQueue.fixCapability', { runner: fixOf(r)!.runner }) }}
                        </NuxtLink>
                      </li>
                    </ul>
                  </dd>
                </template>
              </dl>
              <div class="d-flex flex-wrap ga-2 mt-3">
                <v-btn size="small" variant="outlined" prepend-icon="mdi-open-in-app" :to="link(i)">{{ t('runnerQueue.open') }}</v-btn>
                <v-btn
                  v-if="i.canRequeue"
                  size="small"
                  variant="tonal"
                  color="primary"
                  prepend-icon="mdi-restart"
                  :loading="busy === `requeue:${i.id}`"
                  data-testid="queue-requeue"
                  @click="act(i, 'requeue')"
                >{{ t('runnerQueue.requeue') }}</v-btn>
                <v-btn
                  v-if="i.canCancel"
                  size="small"
                  variant="text"
                  color="error"
                  prepend-icon="mdi-close-circle-outline"
                  :loading="busy === `cancel:${i.id}`"
                  data-testid="queue-cancel"
                  @click="act(i, 'cancel')"
                >{{ t('runnerQueue.cancel') }}</v-btn>
              </div>
            </v-expansion-panel-text>
          </v-expansion-panel>
        </v-expansion-panels>
      </v-card>
    </template>
  </div>
</template>

<style scoped>
.runner-list { list-style: none; margin: 0; padding: 0 16px 12px; }
.runner-list li { padding: 10px 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.runner-list li:first-child { border-top: 0; }
.runner-list__meta { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 4px; padding-left: 18px; overflow-wrap: anywhere; }
.queue-search { min-width: 180px; max-width: 280px; }
.queue-item__head { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.queue-item__why { display: flex; align-items: flex-start; gap: 6px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); overflow-wrap: anywhere; }
.queue-item__why .v-icon { margin-top: 3px; }
.queue-item--focus { box-shadow: inset 3px 0 0 rgb(var(--v-theme-primary)); }
.queue-detail { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; margin: 0; }
.queue-detail dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.queue-detail dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.queue-detail__goal { white-space: pre-wrap; }
.queue-reasons { margin: 0; padding-left: 18px; }
.queue-fix { display: inline-flex; align-items: center; gap: 2px; margin-left: 6px; white-space: nowrap; font-weight: 500; }
@media (max-width: 600px) {
  .queue-detail { grid-template-columns: 1fr; }
  .queue-detail dd { margin-bottom: 6px; }
}
</style>
