<script setup lang="ts">
import type { AssetEnvironment, AssetState, InfraAsset, InfraSource, Person } from '@yoda/shared'
import { ENV_ORDER, KIND_ICONS, assetTree, headlineFacts } from '~/utils/infra'

/**
 * A project's infrastructure (โครงสร้างพื้นฐาน, infra assets §10): environments, each a tree from the machine down to
 * what runs on it, with drift, due and expiry chips, or its retired assets (1.122.1). Members read; PMs and DEVs add, import and change.
 */
const props = defineProps<{ projectId: string; canEdit: boolean; canManage: boolean; people?: Person[] }>()
const emit = defineEmits<{ changed: [] }>()

const { t } = useI18n()
const { dateTime, relative } = useDateFormat()
const api = useApi()
const assets = ref<InfraAsset[] | null>(null)
const links = ref<{ fromId: string; toId: string; kind: string }[]>([])
const sources = ref<InfraSource[]>([])
const loadError = ref<unknown>(null)
const env = ref<AssetEnvironment | 'all'>('all')
const filter = ref<'all' | 'attention'>('all')
const state = ref<AssetState>('active')
const q = ref<string | null>('')
const addOpen = ref(false)
const importOpen = ref(false)
const collecting = ref<string | null>(null)
const collectError = ref('')
const changeOpen = ref(false)
const emergencyOpen = ref(false)
const policyOpen = ref(false)
const history = ref<{ load: () => Promise<void> } | null>(null)
const { me } = useMe()

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const [map, src] = await Promise.all([
      api<{ assets: InfraAsset[]; links: { fromId: string; toId: string; kind: string }[] }>('/infra/map', { query: { projectId: props.projectId, ...(state.value === 'active' ? {} : { state: state.value }) } }),
      api<InfraSource[]>('/infra/sources', { query: { projectId: props.projectId } }).catch(() => [] as InfraSource[]),
    ])
    if (mine !== seq) return
    assets.value = map.assets
    listed.value = state.value
    links.value = map.links
    sources.value = src
    loadError.value = null
  } catch (e) {
    if (mine === seq) loadError.value = e
  }
}
onMounted(load)
defineExpose({ load })
// `listed` is the state the rows on screen belong to: the old rows go at once, the rest of the tab stays in place.
const listed = ref<AssetState | null>('active')
watch(state, async () => {
  env.value = 'all'
  filter.value = 'all'
  listed.value = null
  await load()
})

const attention = (a: InfraAsset) => a.drift !== 'none' || a.due || (a.kind === 'certificate' && typeof a.attributes.notAfter === 'string' && new Date(a.attributes.notAfter).getTime() - Date.now() < 30 * 86_400_000)
const shown = computed(() => {
  const needle = (q.value ?? '').trim().toLowerCase()
  return (assets.value ?? []).filter((a) => (filter.value === 'all' || attention(a)) && (!needle || a.name.toLowerCase().includes(needle) || (a.title ?? '').toLowerCase().includes(needle)))
})
/** Each asset under what it runs on or is part of. */
const parentOf = computed(() => {
  const m = new Map<string, string>()
  for (const l of links.value) if ((l.kind === 'runs_on' || l.kind === 'part_of') && !m.has(l.fromId)) m.set(l.fromId, l.toId)
  return m
})
const envCounts = computed(() => {
  const c = new Map<string, number>()
  for (const a of assets.value ?? []) c.set(a.environment, (c.get(a.environment) ?? 0) + 1)
  return c
})
const groups = computed(() =>
  ENV_ORDER.filter((e) => env.value === 'all' || env.value === e)
    .map((e) => ({ env: e, nodes: assetTree(shown.value.filter((a) => a.environment === e), parentOf.value) }))
    .filter((g) => g.nodes.length),
)
const counts = computed(() => {
  const list = assets.value ?? []
  return { drift: list.filter((a) => a.drift === 'drifted' || a.drift === 'missing').length, unmanaged: list.filter((a) => a.drift === 'unmanaged').length, due: list.filter((a) => a.due).length }
})

async function collect(s: InfraSource) {
  collecting.value = s.id
  collectError.value = ''
  try {
    await api(`/infra/sources/${s.id}/collect`, { method: 'POST' })
    await load()
  } catch (e) {
    collectError.value = t(errorKey(e))
  } finally {
    collecting.value = null
  }
}

function onSaved() {
  load()
  emit('changed')
}
</script>

<template>
  <div data-testid="infra-tab">
    <ErrorState v-if="loadError && !assets" :error="loadError" data-testid="infra-load-error" @retry="load" />
    <SkeletonList v-else-if="!assets" :rows="4" quiet />
    <template v-else>
      <div class="infra-toolbar mb-3">
        <v-chip-group v-model="env" mandatory selected-class="text-primary" class="flex-grow-1" data-testid="infra-env-filter">
          <v-chip value="all" size="small" variant="outlined">{{ t('infra.env.all') }} <span class="count-pill ml-1">{{ assets.length }}</span></v-chip>
          <v-chip v-for="e in ENV_ORDER.filter((x) => envCounts.get(x))" :key="e" :value="e" size="small" variant="outlined">
            {{ t(`infra.env.${e}`) }} <span class="count-pill ml-1">{{ envCounts.get(e) }}</span>
          </v-chip>
        </v-chip-group>
        <div class="d-flex flex-wrap ga-2">
          <v-btn v-if="canEdit" color="primary" size="small" prepend-icon="mdi-plus" data-testid="infra-add" @click="addOpen = true">{{ t('infra.add') }}</v-btn>
          <v-btn v-if="canEdit" variant="tonal" size="small" prepend-icon="mdi-table-arrow-up" data-testid="infra-import" @click="importOpen = true">{{ t('infra.import.button') }}</v-btn>
        </div>
      </div>

      <div class="d-flex flex-wrap align-center ga-3 mb-3">
        <v-text-field v-model="q" :placeholder="t('infra.search')" prepend-inner-icon="mdi-magnify" hide-details clearable class="infra-search" data-testid="infra-search" />
        <InfraStateSelect v-model="state" class="infra-state" />
        <v-btn-toggle v-model="filter" mandatory density="compact" variant="outlined" divided>
          <v-btn value="all" size="small">{{ t('infra.filter.all') }}</v-btn>
          <v-btn value="attention" size="small" data-testid="infra-attention">{{ t('infra.filter.attention') }}</v-btn>
        </v-btn-toggle>
        <span v-if="counts.drift" class="text-caption text-error" data-testid="infra-count-drift">{{ t('infra.counts.drift', { n: counts.drift }) }}</span>
        <span v-if="counts.unmanaged" class="text-caption text-warning">{{ t('infra.counts.unmanaged', { n: counts.unmanaged }) }}</span>
        <span v-if="counts.due" class="text-caption text-warning">{{ t('infra.counts.due', { n: counts.due }) }}</span>
      </div>

      <ErrorState v-if="!listed && loadError" :error="loadError" @retry="load" />
      <SkeletonList v-else-if="!listed" :rows="4" quiet />
      <EmptyState v-else-if="!assets.length && listed === 'retired'" icon="mdi-archive-outline" :title="t('infra.retired.emptyProject')" :text="t('infra.retired.emptyHint')" data-testid="infra-retired-empty" />
      <EmptyState v-else-if="!assets.length" icon="mdi-server-network-outline" :title="t('infra.empty')" :text="t(canEdit ? 'infra.emptyHint' : 'infra.emptyReader')" data-testid="infra-empty">
        <v-btn v-if="canEdit" color="primary" variant="flat" prepend-icon="mdi-plus" @click="addOpen = true">{{ t('infra.add') }}</v-btn>
      </EmptyState>
      <p v-else-if="!groups.length" class="text-medium-emphasis text-body-2">{{ t('infra.noMatch') }}</p>

      <v-card v-for="g in listed ? groups : []" :key="g.env" class="mb-4" :data-testid="`infra-env-${g.env}`">
        <div class="card-head">
          <h2 class="d-flex align-center ga-2">
            <span class="env-dot" :class="`env-dot--${g.env}`" aria-hidden="true" />{{ t(`infra.env.${g.env}`) }}
            <span class="count-pill">{{ g.nodes.length }}</span>
          </h2>
        </div>
        <ul class="asset-list">
          <li v-for="n in g.nodes" :key="n.asset.id" class="asset-row" :style="{ '--depth': n.depth }" data-testid="infra-asset-row">
            <NuxtLink :to="`/infra/assets/${n.asset.id}`" class="asset-row__link">
              <v-icon :icon="KIND_ICONS[n.asset.kind]" size="20" class="asset-row__icon" :aria-label="t(`infra.kind.${n.asset.kind}`)" />
              <div class="asset-row__main">
                <div class="asset-row__name">
                  <span class="font-weight-medium">{{ n.asset.name }}</span>
                  <span v-if="n.asset.title" class="text-medium-emphasis"> · {{ n.asset.title }}</span>
                  <v-icon v-if="n.asset.criticality === 'high'" icon="mdi-alert-decagram-outline" size="14" color="error" class="ml-1" :aria-label="t('infra.field.critical')" />
                </div>
                <div class="text-caption text-medium-emphasis asset-row__facts">
                  {{ t(`infra.kind.${n.asset.kind}`) }}<template v-if="headlineFacts(n.asset)"> · {{ headlineFacts(n.asset) }}</template>
                  <span v-if="n.asset.retiredAt" :title="dateTime(n.asset.retiredAt)" data-testid="infra-retired-at"> · {{ t('infra.retired.when', { when: relative(n.asset.retiredAt) }) }}</span>
                </div>
              </div>
              <InfraChips :asset="n.asset" class="asset-row__chips" />
            </NuxtLink>
          </li>
        </ul>
      </v-card>

      <v-card class="mb-4" data-testid="infra-changes">
        <div class="card-head flex-wrap">
          <h2>{{ t('infra.changes.history.title') }}</h2>
          <div class="d-flex flex-wrap ga-2">
            <v-btn v-if="canEdit" size="small" color="primary" variant="tonal" prepend-icon="mdi-robot-outline" data-testid="infra-change-request" @click="changeOpen = true">{{ t('infra.actions.change') }}</v-btn>
            <v-btn v-if="canEdit" size="small" variant="text" prepend-icon="mdi-alarm-light-outline" data-testid="infra-emergency" @click="emergencyOpen = true">{{ t('infra.changes.emergency.button') }}</v-btn>
            <v-btn v-if="canManage" size="small" variant="text" prepend-icon="mdi-shield-cog-outline" data-testid="infra-policy" @click="policyOpen = true">{{ t('infra.changes.policy.title') }}</v-btn>
          </div>
        </div>
        <div class="card-body"><InfraChangeHistory ref="history" :project-id="projectId" :can-request="canEdit" /></div>
      </v-card>

      <v-card v-if="sources.length" class="mb-4" data-testid="infra-sources">
        <div class="card-head"><h2>{{ t('infra.sources.forProject') }}</h2></div>
        <v-alert v-if="collectError" type="error" variant="tonal" density="compact" class="mx-4 mb-2">{{ collectError }}</v-alert>
        <ul class="asset-list">
          <li v-for="s in sources" :key="s.id" class="source-row">
            <div class="flex-grow-1 min-w-0">
              <div class="font-weight-medium">{{ s.label }}</div>
              <div class="text-caption text-medium-emphasis">
                {{ t(`infra.source.${s.kind}`) }} · {{ s.lastRunAt ? t('infra.sources.lastRun', { when: relative(s.lastRunAt) }) : t('infra.sources.never') }}
              </div>
            </div>
            <StatusChip kind="infraSource" :value="s.lastStatus" size="x-small" />
            <v-btn v-if="canManage" size="small" variant="text" prepend-icon="mdi-refresh" :loading="collecting === s.id" :disabled="!!s.requestedAt" data-testid="infra-collect" @click="collect(s)">
              {{ s.requestedAt ? t('infra.sources.requested') : t('infra.sources.collect') }}
            </v-btn>
          </li>
        </ul>
      </v-card>
    </template>

    <InfraChangeDialog v-model="changeOpen" :project-id="projectId" @created="(v) => navigateTo(`/infra/changes/${v.id}`)" @sent="(c) => navigateTo(`/chat?c=${c}`)" />
    <InfraEmergencyDialog v-model="emergencyOpen" :project-id="projectId" @recorded="history?.load()" />
    <InfraPolicyDialog v-model="policyOpen" :project-id="projectId" :is-admin="!!me?.isAdmin" />
    <InfraAssetDialog v-model="addOpen" :project-id="projectId" :people="people" @saved="onSaved" />
    <InfraImportDialog v-model="importOpen" :project-id="projectId" @imported="onSaved" />
  </div>
</template>

<style scoped>
.infra-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.infra-search { flex: 1 1 220px; max-width: 360px; }
.infra-state { flex: 0 1 180px; min-width: 160px; }
.asset-list { list-style: none; margin: 0; padding: 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.asset-row + .asset-row, .source-row + .source-row { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.asset-row__link { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 10px 16px 10px calc(16px + min(var(--depth), 4) * 20px); color: inherit; text-decoration: none; }
.asset-row__link:hover { background: rgba(var(--v-theme-primary), .04); }
.asset-row__link:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: -2px; }
.asset-row__icon { color: rgb(var(--v-theme-primary)); flex: none; }
.asset-row__main { flex: 1 1 220px; min-width: 0; }
.asset-row__name, .asset-row__facts { overflow-wrap: anywhere; }
.asset-row__chips { flex: 0 1 auto; }
.source-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 10px 16px; }
.env-dot { width: 10px; height: 10px; border-radius: 50%; background: rgb(var(--v-theme-neutral)); }
.env-dot--prod { background: rgb(var(--v-theme-error)); }
.env-dot--test { background: rgb(var(--v-theme-primary)); }
.env-dot--preview { background: rgb(var(--v-theme-info)); }
.min-w-0 { min-width: 0; }
@media (max-width: 599px) {
  .asset-row__link { padding-left: calc(12px + min(var(--depth), 3) * 12px); padding-right: 12px; }
  .infra-search { max-width: none; }
}
</style>
