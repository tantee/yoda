<script setup lang="ts">
import type { ProjectDetail, Repo, ReleaseItem, ReleaseItemStatus, ReleaseState, ReleaseView, Stream, WorkItem } from '@yoda/shared'
import { MERGE_CONFIRMATION_MINUTES } from '@yoda/shared'
import { projectName } from '~/utils/projects'

/**
 * Large projects D6 (as the owner changed it) and D7: the release view. Yoda shows where each item stands and why,
 * proposes the merge order, the version and the changelog; a person confirms or changes them (reorder, skip / hold
 * with a reason, mark done by hand, edit). Only then does Yoda merge, cut the release branch and tag through the host,
 * whose protected branches and approval rules still apply. Every action is in the audit list below.
 */
definePageMeta({ crumbs: [{ key: 'nav.projects', to: '/projects' }] })

const { t, te, locale } = useI18n()
const { date, dateTime } = useDateFormat()
const route = useRoute()
const api = useApi()
const id = route.params.id as string

const view = ref<ReleaseView | null>(null)
const project = ref<ProjectDetail | null>(null)
const loadFailure = ref<unknown>(null)
const error = ref('')
const notice = ref('')
const busy = ref<string | null>(null)

useBreadcrumb(() => {
  if (!view.value) return []
  const p = project.value ? [{ label: projectName(project.value, locale.value), to: `/projects/${project.value.id}?tab=releases` }] : []
  return [...p, { label: `v${view.value.release.version}` }]
})

const release = computed(() => view.value?.release ?? null)
const STATE_COLOR: Record<ReleaseState, string> = { planning: 'default', frozen: 'info', testing: 'warning', released: 'success' }
const STATUS_COLOR: Record<ReleaseItemStatus, string> = { released_ready: 'success', merged: 'info', ready_to_merge: 'primary', pending: 'default', blocked: 'error', held: 'grey' }
const STATUS_ICON: Record<ReleaseItemStatus, string> = {
  released_ready: 'mdi-check-decagram-outline',
  merged: 'mdi-source-merge',
  ready_to_merge: 'mdi-source-pull',
  pending: 'mdi-progress-clock',
  blocked: 'mdi-alert-octagon-outline',
  held: 'mdi-pause-circle-outline',
}
const reasonText = (r: string) => (te(`releases.reason.${r}`) ? t(`releases.reason.${r}`) : r)
const whyText = (w: string) => {
  if (w.startsWith('files:')) return t('releases.why.files', { n: Number(w.slice(6)) })
  return te(`releases.why.${w}`) ? t(`releases.why.${w}`) : w
}
const failText = (e: unknown) => {
  const d = (e as { data?: { error?: string; reason?: string; ids?: string[] } })?.data
  const r = d?.reason
  if (r && te(`releases.fail.${r}`)) return t(`releases.fail.${r}`, { repos: (d?.ids ?? []).join(', ') })
  if (r?.startsWith('host_')) return t('releases.fail.host', { code: r.slice(5) })
  if (d?.error === 'name_taken') return t('releases.versionTaken')
  return t(errorKey(e))
}
const itemById = computed(() => new Map((view.value?.items ?? []).map(i => [i.workItemId, i])))
const counts = computed(() => {
  const c: Partial<Record<ReleaseItemStatus, number>> = {}
  for (const i of view.value?.items ?? []) c[i.status] = (c[i.status] ?? 0) + 1
  return c
})
const running = computed(() => release.value?.merge.state === 'running' || release.value?.merge.state === 'waiting')
const released = computed(() => release.value?.state === 'released')

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const v = await api<ReleaseView>(`/releases/${id}`)
    if (mine !== seq) return
    view.value = v
    loadFailure.value = null
    if (!project.value) project.value = await api<ProjectDetail>(`/projects/${v.release.projectId}`).catch(() => null)
    resetPlan()
  } catch (e) {
    if (mine === seq) loadFailure.value = e
  }
}

async function run(key: string, fn: () => Promise<ReleaseView | { view: ReleaseView } | unknown>, done?: string) {
  error.value = ''
  notice.value = ''
  busy.value = key
  try {
    const out = await fn()
    const v = (out as { view?: ReleaseView })?.view ?? (out as ReleaseView)
    if (v && (v as ReleaseView).release) {
      view.value = v as ReleaseView
      resetPlan()
    } else await load()
    if (done) notice.value = done
    return true
  } catch (e) {
    error.value = failText(e)
    await load()
    return false
  } finally {
    busy.value = null
  }
}

/* -------------------------------------------------------------- plan */
type PlanRow = { workItemId: string; skip: boolean; skipReason: string; manual: boolean }
const plan = ref<PlanRow[]>([])
const planDirty = ref(false)
function resetPlan() {
  if (planDirty.value || !view.value) return
  const ready = view.value.items.filter(i => i.status === 'ready_to_merge')
  const suggested = view.value.suggestion.order.map(o => o.workItemId)
  // The person's earlier order first (positions), then Yoda's suggestion.
  const byPos = [...ready].filter(i => i.position !== null).sort((a, b) => a.position! - b.position!).map(i => i.workItemId)
  const order = [...new Set([...byPos.filter(x => suggested.includes(x)), ...suggested])]
  plan.value = order.map(workItemId => ({ workItemId, skip: false, skipReason: '', manual: false }))
}
const whyOf = (wid: string) => view.value?.suggestion.order.find(o => o.workItemId === wid)?.why ?? []
function move(i: number, d: -1 | 1) {
  const j = i + d
  if (j < 0 || j >= plan.value.length) return
  const next = [...plan.value]
  ;[next[i], next[j]] = [next[j]!, next[i]!]
  plan.value = next
  planDirty.value = true
}
function resetToSuggestion() {
  planDirty.value = false
  resetPlan()
}
const toMerge = computed(() => plan.value.filter(p => !p.skip && !p.manual))
const planValid = computed(() => toMerge.value.length > 0 && plan.value.every(p => !p.skip || p.skipReason.trim()))
const confirmOpen = ref(false)
async function confirmPlan() {
  const ok = await run('plan', () =>
    api<ReleaseView>(`/releases/${id}/merge`, {
      method: 'POST',
      body: {
        order: toMerge.value.map(p => p.workItemId),
        skip: plan.value.filter(p => p.skip).map(p => ({ workItemId: p.workItemId, reason: p.skipReason.trim() })),
        manual: plan.value.filter(p => p.manual && !p.skip).map(p => p.workItemId),
        // Security review of #113: the confirmation binds to the commits shown here; a push since stops the merge.
        heads: toMerge.value.flatMap(p => (itemById.value.get(p.workItemId)?.mrs ?? []).filter(m => m.state === 'opened' && m.headSha).map(m => ({ mergeRequestId: m.id, headSha: m.headSha! }))),
      },
    }), t('releases.planConfirmed'))
  confirmOpen.value = false
  if (ok) planDirty.value = false
}
const stopMerge = () => run('stop', () => api<ReleaseView>(`/releases/${id}/merge/stop`, { method: 'POST' }))

/* ------------------------------------------------------------- items */
const holdOpen = ref(false)
const holdItem = ref<ReleaseItem | null>(null)
const holdReason = ref('')
function askHold(i: ReleaseItem) {
  holdItem.value = i
  holdReason.value = ''
  holdOpen.value = true
}
async function hold() {
  const i = holdItem.value!
  await run('hold', () => api<ReleaseView>(`/releases/${id}/items/${i.workItemId}/hold`, { method: 'POST', body: { reason: holdReason.value.trim() } }))
  holdOpen.value = false
}
const unhold = (i: ReleaseItem) => run(`unhold:${i.workItemId}`, () => api<ReleaseView>(`/releases/${id}/items/${i.workItemId}/hold`, { method: 'DELETE' }))
const removeItem = (i: ReleaseItem) => run(`remove:${i.workItemId}`, () => api<ReleaseView>(`/releases/${id}/items/${i.workItemId}`, { method: 'DELETE' }))

const addOpen = ref(false)
const candidates = ref<WorkItem[]>([])
const streams = ref<Stream[]>([])
const addPicked = ref<string[]>([])
const addStream = ref<string | null>(null)
watch(addOpen, async (v) => {
  if (!v || !release.value) return
  addPicked.value = []
  addStream.value = null
  const [items, ss] = await Promise.all([
    api<WorkItem[]>(`/projects/${release.value.projectId}/work-items`).catch(() => []),
    api<Stream[]>(`/projects/${release.value.projectId}/streams`).catch(() => []),
  ])
  candidates.value = items.filter(w => w.state !== 'cancelled' && !itemById.value.has(w.id))
  streams.value = ss
})
async function addItems() {
  await run('add', () =>
    api<ReleaseView>(`/releases/${id}/items`, { method: 'POST', body: { workItemIds: addPicked.value, ...(addStream.value ? { streamId: addStream.value } : {}) } }))
  addOpen.value = false
}

/* --------------------------------------------------- freeze, testing */
const freeze = () =>
  run('freeze', () => api<{ repos: { repoPath: string; ok: boolean }[]; view: ReleaseView }>(`/releases/${id}/freeze`, { method: 'POST' }).then((r) => {
    const failed = r.repos.filter(x => !x.ok)
    if (failed.length) error.value = t('releases.freezeFailed', { repos: failed.map(x => x.repoPath).join(', ') })
    return r
  }), t('releases.frozenDone'))
const setState = (state: 'planning' | 'testing') => run(`state:${state}`, () => api<ReleaseView>(`/releases/${id}`, { method: 'PATCH', body: { state } }))

/* ---------------------------------------------------------- changelog */
const changelogTh = ref('')
const changelogEn = ref('')
const changelogAi = ref<boolean | null>(null)
watch(release, (r) => {
  if (!r) return
  if (!changelogTh.value) changelogTh.value = r.changelogTh
  if (!changelogEn.value) changelogEn.value = r.changelogEn
}, { immediate: true })
const changelogDirty = computed(() => !!release.value && (changelogTh.value !== release.value.changelogTh || changelogEn.value !== release.value.changelogEn))
async function draft() {
  busy.value = 'draft'
  error.value = ''
  try {
    const d = await api<{ th: string; en: string; ai: boolean }>(`/releases/${id}/changelog-draft`, { method: 'POST' })
    changelogTh.value = d.th
    changelogEn.value = d.en
    changelogAi.value = d.ai
  } catch (e) {
    error.value = failText(e)
  } finally {
    busy.value = null
  }
}
const saveChangelog = () => run('changelog', () => api<ReleaseView>(`/releases/${id}`, { method: 'PATCH', body: { changelogTh: changelogTh.value, changelogEn: changelogEn.value } }), t('releases.changelogSaved'))

/* ---------------------------------------------------------------- tag */
const tagOpen = ref(false)
const tagVersion = ref('')
const tagResults = ref<{ repoPath: string; ok: boolean; error: string | null }[]>([])
/** Public repositories the host reported: the person acknowledges the changelog goes public before Yoda tags. */
const tagPublic = ref<string[]>([])
const tagAck = ref(false)
watch(tagOpen, (v) => {
  if (v && view.value) {
    tagVersion.value = view.value.release.version
    tagResults.value = []
    tagPublic.value = []
    tagAck.value = false
  }
})
const tagError = (code: string) => (te(`releases.fail.${code}`) ? t(`releases.fail.${code}`, { repos: '' }) : code)
async function tag() {
  await run('tag', async () => {
    const r = await api<{ repos: { repoPath: string; ok: boolean; error: string | null }[]; view: ReleaseView }>(`/releases/${id}/tag`, {
      method: 'POST',
      body: { version: tagVersion.value.trim(), changelogTh: changelogTh.value, changelogEn: changelogEn.value, acknowledgePublic: tagAck.value },
    }).catch((e: unknown) => {
      const d = (e as { data?: { reason?: string; ids?: string[] } })?.data
      if (d?.reason === 'public_repo') tagPublic.value = d.ids ?? []
      throw e
    })
    tagResults.value = r.repos
    if (r.repos.every(x => x.ok)) tagOpen.value = false
    return r
  }, t('releases.tagged'))
}
const manualOpen = ref(false)
const repos = ref<Repo[]>([])
const manualRepo = ref<string | null>(null)
const manualTag = ref('')
watch(manualOpen, async (v) => {
  if (v && release.value && !repos.value.length) repos.value = await api<Repo[]>(`/projects/${release.value.projectId}/repos`).catch(() => [])
  manualTag.value = release.value ? `v${release.value.version}` : ''
})
async function recordManual() {
  const ok = await run('manual', () => api<ReleaseView>(`/releases/${id}/tags/manual`, { method: 'POST', body: { repoId: manualRepo.value, tag: manualTag.value.trim() } }))
  if (ok) manualOpen.value = false
}

const auditText = (e: ReleaseView['audit'][number]) => {
  const p = e.payload as Record<string, unknown>
  const item = e.workItemId ? itemById.value.get(e.workItemId)?.title : null
  return t(`releases.audit.${e.type.replace('release.', '')}`, { item: item ?? '', version: String(p.version ?? ''), reason: String(p.reason ?? ''), tag: String(p.tag ?? ''), branch: String(p.branch ?? ''), added: String(p.added ?? 0), carried: String(p.carried ?? 0), from: String(p.fromVersion ?? '') })
}

onMounted(load)
useLiveEvents((e) => {
  if (release.value && e.projectId === release.value.projectId && (e.type.startsWith('release.') || e.type.startsWith('code.') || e.type.startsWith('task.'))) void load()
}, load)
</script>

<template>
  <div>
    <ErrorState v-if="loadFailure && !view" :error="loadFailure" data-testid="load-error" @retry="load" />
    <SkeletonDetail v-else-if="!view" />
    <template v-if="view && release">
      <PageHeader :title="`v${release.version}${release.name ? ` · ${release.name}` : ''}`">
        <template #actions>
          <v-btn v-if="view.can.plan && release.state === 'planning'" variant="tonal" prepend-icon="mdi-plus" data-testid="release-add" @click="addOpen = true">{{ t('releases.addItems') }}</v-btn>
          <v-btn v-if="view.can.tag && release.state === 'planning'" variant="tonal" color="info" prepend-icon="mdi-lock-outline" :loading="busy === 'freeze'" :disabled="running" data-testid="release-freeze" @click="freeze">
            {{ view.releaseBranches ? t('releases.freezeBranch', { branch: `release/${release.version.split('.').slice(0, 2).join('.')}` }) : t('releases.freeze') }}
          </v-btn>
          <v-btn v-if="view.can.tag && release.state === 'frozen'" variant="tonal" color="warning" prepend-icon="mdi-test-tube" :loading="busy === 'state:testing'" data-testid="release-testing" @click="setState('testing')">{{ t('releases.startTesting') }}</v-btn>
          <v-btn v-if="view.can.tag" color="primary" prepend-icon="mdi-tag-check-outline" :disabled="!!view.tagBlocked" data-testid="release-tag-open" @click="tagOpen = true">{{ t('releases.tagAction') }}</v-btn>
        </template>
        <template #meta>
          <v-chip size="small" :color="STATE_COLOR[release.state]" variant="tonal" data-testid="release-state">{{ t(`releases.state.${release.state}`) }}</v-chip>
          <v-chip v-if="view.train" size="small" variant="outlined" prepend-icon="mdi-train" data-testid="release-train">{{ t('trains.trainChip', { name: view.train.name }) }}</v-chip>
          <span v-if="release.departure">{{ t('trains.departure', { when: dateTime(release.departure) }) }}</span>
          <span v-if="release.branch" class="d-inline-flex align-center ga-1"><v-icon icon="mdi-source-branch" size="16" aria-hidden="true" /><code>{{ release.branch }}</code></span>
          <span v-if="release.targetDate">{{ t('releases.target', { date: date(release.targetDate) }) }}</span>
          <span v-if="release.releasedAt">{{ t('releases.releasedOn', { date: date(release.releasedAt) }) }}</span>
          <span class="tabular-nums" data-testid="release-counts">
            {{ t('releases.countsLine', { ready: (counts.released_ready ?? 0), merged: (counts.merged ?? 0), toMerge: (counts.ready_to_merge ?? 0), other: (counts.pending ?? 0) + (counts.blocked ?? 0) }) }}
          </span>
        </template>
      </PageHeader>

      <v-alert v-if="error" type="error" variant="tonal" density="compact" closable class="mb-4" data-testid="release-error" @click:close="error = ''">{{ error }}</v-alert>
      <v-alert v-if="notice" type="success" variant="tonal" density="compact" closable class="mb-4" data-testid="release-notice" @click:close="notice = ''">{{ notice }}</v-alert>
      <v-alert v-if="view.heldFlags.length" type="warning" variant="tonal" density="compact" class="mb-4" icon="mdi-flag-off-outline" data-testid="release-held-flags">
        {{ t('releases.heldFlags') }}
        <code v-for="f in view.heldFlags" :key="f.workItemId" class="ml-1">{{ f.flag }}</code>
      </v-alert>
      <v-alert v-if="release.merge.state !== 'idle'" :type="release.merge.state === 'stopped' ? 'warning' : release.merge.state === 'done' ? 'success' : 'info'" variant="tonal" density="compact" class="mb-4" data-testid="release-merge-state" :data-state="release.merge.state">
        <div class="d-flex align-center justify-space-between flex-wrap ga-2">
          <span>
            {{ t(`releases.merge.${release.merge.state}`, { done: release.merge.done.length, total: release.merge.order.length }) }}
            <template v-if="release.merge.stoppedAt && itemById.get(release.merge.stoppedAt)"> — {{ itemById.get(release.merge.stoppedAt)!.title }}</template>
            <template v-if="release.merge.reason">: {{ reasonText(release.merge.reason.startsWith('host_') ? 'host' : release.merge.reason) }}</template>
          </span>
          <v-btn v-if="running && view.can.plan" size="small" variant="tonal" color="warning" :loading="busy === 'stop'" data-testid="release-merge-stop" @click="stopMerge">{{ t('releases.stop') }}</v-btn>
        </div>
      </v-alert>

      <div class="release-grid">
        <div class="min-w-0">
          <!-- Items and where each stands -->
          <v-card class="mb-4" data-testid="release-items">
            <div class="rl-head"><h2 class="text-subtitle-2">{{ t('releases.items') }}</h2></div>
            <EmptyState v-if="!view.items.length" data-testid="release-items-empty" icon="mdi-tray-plus" :title="t('releases.noItems')" :text="t('releases.noItemsHint')" />
            <div v-for="i in view.items" :key="i.workItemId" class="rl-item" data-testid="release-item" :data-status="i.status">
              <div class="d-flex align-start justify-space-between flex-wrap ga-2">
                <div class="min-w-0">
                  <NuxtLink :to="`/work-items/${i.workItemId}`" class="text-body-1 font-weight-medium rl-title">{{ i.title }}</NuxtLink>
                  <div class="d-flex flex-wrap align-center ga-1 mt-1">
                    <v-chip size="x-small" variant="outlined">{{ t(`releases.kind.${i.kind}`) }}</v-chip>
                    <v-chip v-if="i.streamName" size="x-small" variant="outlined" prepend-icon="mdi-source-branch">{{ i.streamName }}</v-chip>
                    <v-chip v-if="i.featureFlag" size="x-small" variant="tonal" prepend-icon="mdi-flag-outline"><code>{{ i.featureFlag }}</code></v-chip>
                    <v-chip v-if="i.breaking" size="x-small" color="warning" variant="tonal">{{ t('streams.breakingChip') }}</v-chip>
                    <v-chip v-if="i.manual" size="x-small" variant="tonal">{{ t('releases.manualChip') }}</v-chip>
                    <v-chip v-if="i.carriedFrom" size="x-small" variant="tonal" color="info" prepend-icon="mdi-redo" data-testid="release-item-carried">{{ t('trains.carried', { version: i.carriedFrom.version }) }}</v-chip>
                    <span v-if="i.stepName" class="text-caption text-medium-emphasis">{{ t('releases.inStep', { step: i.stepName }) }}</span>
                  </div>
                </div>
                <div class="d-flex flex-column align-end ga-1">
                  <v-chip size="small" :color="STATUS_COLOR[i.status]" variant="tonal" :prepend-icon="STATUS_ICON[i.status]" data-testid="release-item-status">{{ t(`releases.status.${i.status}`) }}</v-chip>
                  <span class="text-caption text-medium-emphasis text-right">{{ i.status === 'held' ? i.heldReason : reasonText(i.reason) }}</span>
                </div>
              </div>
              <div v-for="m in i.mrs" :key="m.id" class="rl-mr">
                <a :href="m.url" target="_blank" rel="noopener noreferrer" class="text-body-2">{{ m.repoPath }} !{{ m.mrIid }}</a>
                <span class="text-caption text-medium-emphasis ml-1">{{ t(`gitlab.pipeline.${m.pipeline}`) }}</span>
                <WorkItemMrHealth :merge-request-id="m.id" :health="m.health" :open="m.state === 'opened'" :can-update="view.can.plan && !released" @updated="load" />
              </div>
              <div v-if="view.can.plan && !released" class="d-flex ga-2 mt-2">
                <v-btn v-if="i.status !== 'held'" size="x-small" variant="text" prepend-icon="mdi-pause" :disabled="running" data-testid="release-item-hold" @click="askHold(i)">{{ t('releases.hold') }}</v-btn>
                <v-btn v-else size="x-small" variant="text" prepend-icon="mdi-play" :loading="busy === `unhold:${i.workItemId}`" :disabled="running" data-testid="release-item-unhold" @click="unhold(i)">{{ t('releases.unhold') }}</v-btn>
                <v-btn v-if="release.state === 'planning'" size="x-small" variant="text" color="error" prepend-icon="mdi-close" :loading="busy === `remove:${i.workItemId}`" data-testid="release-item-remove" @click="removeItem(i)">{{ t('releases.remove') }}</v-btn>
              </div>
            </div>
          </v-card>

          <!-- Yoda's proposed merge order, for a person to confirm or change -->
          <v-card v-if="view.can.plan && !released && plan.length" class="mb-4" data-testid="release-plan">
            <div class="rl-head">
              <h2 class="text-subtitle-2">{{ t('releases.planTitle') }}</h2>
              <v-btn v-if="planDirty" size="x-small" variant="text" data-testid="release-plan-reset" @click="resetToSuggestion">{{ t('releases.planReset') }}</v-btn>
            </div>
            <div class="pa-4">
              <p class="text-body-2 text-medium-emphasis mb-3">{{ t('releases.planHint') }}</p>
              <ol class="rl-plan">
                <li v-for="(p, n) in plan" :key="p.workItemId" class="rl-plan__row" data-testid="release-plan-row">
                  <div class="d-flex align-center ga-1">
                    <span class="rl-plan__n tabular-nums">{{ n + 1 }}</span>
                    <div class="d-flex flex-column">
                      <v-btn icon="mdi-chevron-up" size="x-small" variant="text" density="compact" :disabled="n === 0 || running" :aria-label="t('releases.moveUp')" data-testid="release-plan-up" @click="move(n, -1)" />
                      <v-btn icon="mdi-chevron-down" size="x-small" variant="text" density="compact" :disabled="n === plan.length - 1 || running" :aria-label="t('releases.moveDown')" data-testid="release-plan-down" @click="move(n, 1)" />
                    </div>
                    <div class="min-w-0 flex-grow-1">
                      <div class="text-body-2 font-weight-medium" :class="{ 'text-decoration-line-through text-medium-emphasis': p.skip }">{{ itemById.get(p.workItemId)?.title }}</div>
                      <div class="d-flex flex-wrap ga-1 mt-1">
                        <v-chip v-for="w in whyOf(p.workItemId)" :key="w" size="x-small" variant="tonal" color="secondary">{{ whyText(w) }}</v-chip>
                      </div>
                    </div>
                  </div>
                  <div class="d-flex flex-wrap align-center ga-3 mt-1 rl-plan__opts">
                    <v-checkbox v-model="p.skip" :label="t('releases.skip')" density="compact" hide-details :disabled="running" data-testid="release-plan-skip" @update:model-value="planDirty = true" />
                    <v-checkbox v-model="p.manual" :label="t('releases.manual')" density="compact" hide-details :disabled="running || p.skip" data-testid="release-plan-manual" @update:model-value="planDirty = true" />
                  </div>
                  <v-text-field v-if="p.skip" v-model="p.skipReason" :label="t('releases.skipReason')" density="compact" hide-details="auto" maxlength="1000" class="mt-1" data-testid="release-plan-skip-reason" @update:model-value="planDirty = true" />
                </li>
              </ol>
              <div class="d-flex justify-end mt-3">
                <v-btn v-if="view.can.tag" color="primary" variant="flat" prepend-icon="mdi-source-merge" :disabled="!planValid || running" data-testid="release-plan-confirm" @click="confirmOpen = true">{{ t('releases.planConfirm', { n: toMerge.length }) }}</v-btn>
                <span v-else class="text-caption text-medium-emphasis" data-testid="release-plan-pm-only">{{ t('releases.confirmPmOnly') }}</span>
              </div>
            </div>
          </v-card>
        </div>

        <aside class="min-w-0">
          <!-- Version and changelog (D7) -->
          <v-card class="mb-4" data-testid="release-version">
            <div class="rl-head"><h2 class="text-subtitle-2">{{ t('releases.versionTitle') }}</h2></div>
            <div class="pa-4">
              <div class="text-h6 tabular-nums">v{{ release.version }}</div>
              <p class="text-body-2 text-medium-emphasis mb-0" data-testid="release-suggestion">
                {{ view.suggestion.previous
                  ? t('releases.suggestion', { version: view.suggestion.version, bump: t(`releases.bump.${view.suggestion.bump}`), previous: `v${view.suggestion.previous}` })
                  : t('releases.suggestionFirst', { version: view.suggestion.version, bump: t(`releases.bump.${view.suggestion.bump}`) }) }}
              </p>
            </div>
          </v-card>
          <v-card class="mb-4" data-testid="release-changelog">
            <div class="rl-head">
              <h2 class="text-subtitle-2">{{ t('releases.changelog') }}</h2>
              <v-btn v-if="view.can.plan && !released" size="x-small" variant="tonal" color="primary" prepend-icon="mdi-auto-fix" :loading="busy === 'draft'" data-testid="release-changelog-draft" @click="draft">{{ t('releases.draft') }}</v-btn>
            </div>
            <div class="pa-4 d-flex flex-column ga-3">
              <p v-if="changelogAi !== null" class="text-caption text-medium-emphasis mb-0">{{ changelogAi ? t('releases.draftAi') : t('releases.draftList') }}</p>
              <v-textarea v-model="changelogTh" :label="t('releases.changelogTh')" rows="5" auto-grow density="compact" :readonly="!view.can.plan || released" data-testid="release-changelog-th" />
              <v-textarea v-model="changelogEn" :label="t('releases.changelogEn')" rows="5" auto-grow density="compact" :readonly="!view.can.plan || released" data-testid="release-changelog-en" />
              <div v-if="view.can.plan && !released" class="d-flex justify-end">
                <v-btn size="small" variant="flat" color="primary" :disabled="!changelogDirty" :loading="busy === 'changelog'" data-testid="release-changelog-save" @click="saveChangelog">{{ t('common.save') }}</v-btn>
              </div>
            </div>
          </v-card>
          <v-card class="mb-4" data-testid="release-tags">
            <div class="rl-head">
              <h2 class="text-subtitle-2">{{ t('releases.tags') }}</h2>
              <v-btn v-if="view.can.tag" size="x-small" variant="text" data-testid="release-manual-tag" @click="manualOpen = true">{{ t('releases.manualTag') }}</v-btn>
            </div>
            <div class="pa-4">
              <p v-if="!release.tags.length" class="text-caption text-medium-emphasis mb-0">{{ view.tagBlocked ? t(`releases.tagBlocked.${view.tagBlocked}`) : t('releases.noTags') }}</p>
              <div v-for="tg in release.tags" :key="`${tg.repoId}:${tg.tag}`" class="text-body-2">
                <code>{{ tg.tag }}</code> · {{ tg.repoPath }}
                <a v-if="tg.url" :href="tg.url" target="_blank" rel="noopener noreferrer" class="ml-1">{{ t('releases.openRelease') }}</a>
                <span v-if="tg.byHand" class="text-caption text-medium-emphasis ml-1">({{ t('releases.byHand') }})</span>
              </div>
            </div>
          </v-card>
          <v-card class="mb-4" data-testid="release-audit">
            <div class="rl-head"><h2 class="text-subtitle-2">{{ t('releases.auditTitle') }}</h2></div>
            <div class="pa-4">
              <p v-if="!view.audit.length" class="text-caption text-medium-emphasis mb-0">{{ t('releases.noAudit') }}</p>
              <div v-for="e in view.audit" :key="e.id" class="rl-audit" data-testid="release-audit-row">
                <div class="text-body-2">{{ auditText(e) }}</div>
                <div class="text-caption text-medium-emphasis">{{ e.actorName ?? t('releases.system') }} · {{ dateTime(e.at) }}</div>
              </div>
            </div>
          </v-card>
        </aside>
      </div>

      <!-- Confirm the plan -->
      <v-dialog v-model="confirmOpen" max-width="520">
        <v-card data-testid="release-confirm-dialog">
          <v-card-title>{{ t('releases.confirmTitle') }}</v-card-title>
          <v-card-text>
            <p class="text-body-2">{{ t('releases.confirmText') }}</p>
            <ol class="pl-5">
              <li v-for="p in toMerge" :key="p.workItemId" class="text-body-2">
                {{ itemById.get(p.workItemId)?.title }}
                <span v-for="m in (itemById.get(p.workItemId)?.mrs ?? []).filter(x => x.state === 'opened')" :key="m.id" class="text-caption text-medium-emphasis font-mono" data-testid="release-confirm-sha"> {{ m.repoPath }}@{{ (m.headSha ?? '').slice(0, 8) }}</span>
              </li>
            </ol>
            <p class="text-caption text-medium-emphasis mt-2 mb-0">{{ t('releases.confirmCommits', { minutes: MERGE_CONFIRMATION_MINUTES }) }}</p>
            <p v-if="plan.some(p => p.skip)" class="text-body-2 mt-2 mb-0">{{ t('releases.confirmSkip', { n: plan.filter(p => p.skip).length }) }}</p>
          </v-card-text>
          <v-card-actions>
            <v-spacer />
            <v-btn variant="text" @click="confirmOpen = false">{{ t('common.cancel') }}</v-btn>
            <v-btn color="primary" variant="flat" :loading="busy === 'plan'" data-testid="release-confirm" @click="confirmPlan">{{ t('releases.confirmGo') }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-dialog>

      <!-- Hold an item -->
      <v-dialog v-model="holdOpen" max-width="480">
        <v-card>
          <v-card-title>{{ t('releases.holdTitle') }}</v-card-title>
          <v-card-text>
            <p class="text-body-2">{{ holdItem?.title }}</p>
            <v-textarea v-model="holdReason" :label="t('releases.holdReason')" rows="2" auto-grow density="compact" maxlength="1000" data-testid="release-hold-reason" />
            <p v-if="holdItem?.featureFlag" class="text-caption text-medium-emphasis mb-0">{{ t('releases.holdFlag', { flag: holdItem.featureFlag }) }}</p>
          </v-card-text>
          <v-card-actions>
            <v-spacer />
            <v-btn variant="text" @click="holdOpen = false">{{ t('common.cancel') }}</v-btn>
            <v-btn color="primary" variant="flat" :disabled="!holdReason.trim()" :loading="busy === 'hold'" data-testid="release-hold-save" @click="hold">{{ t('releases.hold') }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-dialog>

      <!-- Add items -->
      <v-dialog v-model="addOpen" max-width="560" scrollable>
        <v-card data-testid="release-add-dialog">
          <v-card-title>{{ t('releases.addItems') }}</v-card-title>
          <v-card-text class="d-flex flex-column ga-3">
            <v-select
              v-if="streams.length"
              v-model="addStream"
              :items="[{ value: null, title: t('releases.noStreamPick') }, ...streams.map(s => ({ value: s.id, title: s.nameTh }))]"
              :label="t('releases.addStream')"
              density="compact"
              hide-details
              data-testid="release-add-stream"
            />
            <v-autocomplete
              v-model="addPicked"
              :items="candidates"
              item-title="title"
              item-value="id"
              multiple
              chips
              closable-chips
              :label="t('releases.addPick')"
              density="compact"
              data-testid="release-add-items"
            />
          </v-card-text>
          <v-card-actions>
            <v-spacer />
            <v-btn variant="text" @click="addOpen = false">{{ t('common.cancel') }}</v-btn>
            <v-btn color="primary" variant="flat" :disabled="!addPicked.length && !addStream" :loading="busy === 'add'" data-testid="release-add-save" @click="addItems">{{ t('releases.add') }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-dialog>

      <!-- Tag and release -->
      <v-dialog v-model="tagOpen" max-width="640" scrollable>
        <v-card data-testid="release-tag-dialog">
          <v-card-title>{{ t('releases.tagTitle') }}</v-card-title>
          <v-card-text class="d-flex flex-column ga-3">
            <p class="text-body-2 mb-0">{{ t('releases.tagText', { at: release.branch ?? t('releases.defaultBranch') }) }}</p>
            <v-text-field v-model="tagVersion" :label="t('releases.version')" :hint="t('releases.tagVersionHint', { version: view.suggestion.version })" persistent-hint density="compact" prefix="v" data-testid="release-tag-version" />
            <v-textarea v-model="changelogTh" :label="t('releases.changelogTh')" rows="4" auto-grow density="compact" data-testid="release-tag-changelog-th" />
            <v-textarea v-model="changelogEn" :label="t('releases.changelogEn')" rows="4" auto-grow density="compact" data-testid="release-tag-changelog-en" />
            <p class="text-caption text-medium-emphasis mb-0">{{ t('releases.tagPinned') }}</p>
            <v-alert v-if="tagPublic.length" type="warning" variant="tonal" density="compact" data-testid="release-tag-public">
              {{ t('releases.fail.public_repo', { repos: tagPublic.join(', ') }) }}
              <v-checkbox v-model="tagAck" :label="t('releases.publicAck')" density="compact" hide-details data-testid="release-tag-public-ack" />
            </v-alert>
            <div v-for="r in tagResults" :key="r.repoPath" class="text-body-2" data-testid="release-tag-result">
              <v-icon :icon="r.ok ? 'mdi-check' : 'mdi-alert-outline'" :color="r.ok ? 'success' : 'warning'" size="16" /> {{ r.repoPath }}<span v-if="r.error"> — {{ tagError(r.error) }}</span>
            </div>
          </v-card-text>
          <v-card-actions>
            <v-spacer />
            <v-btn variant="text" @click="tagOpen = false">{{ t('common.cancel') }}</v-btn>
            <v-btn color="primary" variant="flat" :loading="busy === 'tag'" data-testid="release-tag" @click="tag">{{ t('releases.tagGo', { tag: `v${tagVersion}` }) }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-dialog>

      <!-- A tag made by hand -->
      <v-dialog v-model="manualOpen" max-width="480">
        <v-card>
          <v-card-title>{{ t('releases.manualTag') }}</v-card-title>
          <v-card-text class="d-flex flex-column ga-3">
            <p class="text-body-2 mb-0">{{ t('releases.manualTagHint') }}</p>
            <v-select v-model="manualRepo" :items="repos" item-title="pathWithNamespace" item-value="id" :label="t('releases.repo')" density="compact" />
            <v-text-field v-model="manualTag" :label="t('releases.tagName')" density="compact" />
          </v-card-text>
          <v-card-actions>
            <v-spacer />
            <v-btn variant="text" @click="manualOpen = false">{{ t('common.cancel') }}</v-btn>
            <v-btn color="primary" variant="flat" :disabled="!manualRepo || !manualTag.trim()" :loading="busy === 'manual'" @click="recordManual">{{ t('releases.record') }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-dialog>
    </template>
  </div>
</template>

<style scoped>
.release-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
@media (min-width: 1100px) { .release-grid { grid-template-columns: minmax(0, 1.6fr) minmax(320px, 1fr); } }
.rl-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 48px; padding: 8px 16px;
  border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.rl-head h2 { margin: 0; font-weight: 600; }
.rl-item { padding: 12px 16px; }
.rl-item + .rl-item { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.rl-title { overflow-wrap: anywhere; }
.rl-mr { margin-top: 6px; padding-left: 8px; border-left: 2px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.rl-plan { list-style: none; padding: 0; margin: 0; }
.rl-plan__row { padding: 8px 0; }
.rl-plan__row + .rl-plan__row { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.rl-plan__n { width: 1.5em; text-align: right; font-weight: 600; }
.rl-plan__opts { padding-left: 3.5em; }
.rl-audit + .rl-audit { margin-top: 8px; }
.min-w-0 { min-width: 0; }
</style>
