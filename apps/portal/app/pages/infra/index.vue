<script setup lang="ts">
import { AssetEnvironment, AssetKind, AssetState, DriftState, type InfraAsset, type InfraChangeSummary, type InfraSshMe } from '@yoda/shared'
import { KIND_ICONS, headlineFacts } from '~/utils/infra'

/**
 * Every infrastructure asset the viewer may see, across projects (infra assets §10): filters by environment, kind
 * and state (`?drift=unmanaged` lists what collectors found and nobody adopted; `?state=retired` lists only the retired
 * ones, the way back to them, 1.122.1). Admins also see unassigned assets,
 * reach the sources page, and see change activity per project over 30 days: production changes, urgent ones (outside
 * the change window), merges without Yoda's approval, and reviews after the fact still due.
 */
const { t } = useI18n()
const { dateTime, relative } = useDateFormat()
const { me } = useMe()
const api = useApi()
const route = useRoute()
const router = useRouter()
const assets = ref<InfraAsset[] | null>(null)
const loadError = ref<unknown>(null)
const pick = <T extends string>(v: unknown, values: readonly T[]) => (values.includes(v as T) ? (v as T) : null)
const environment = ref<AssetEnvironment | null>(pick(route.query.environment, AssetEnvironment.options))
const kind = ref<AssetKind | null>(pick(route.query.kind, AssetKind.options))
const drift = ref<DriftState | null>(pick(route.query.drift, DriftState.options))
const state = ref<AssetState>(pick(route.query.state, AssetState.options) ?? 'active')
const due = ref(route.query.due === '1')
// The clear button sets null.
const q = ref<string | null>(typeof route.query.q === 'string' ? route.query.q : '')

const opts = <T extends string>(values: readonly T[], prefix: string) => values.map((v) => ({ value: v, title: t(`${prefix}.${v}`) }))
const envItems = computed(() => opts(AssetEnvironment.options, 'infra.env'))
const kindItems = computed(() => opts(AssetKind.options, 'infra.kind'))
const driftItems = computed(() => opts(DriftState.options, 'infra.driftState'))

let seq = 0
async function load() {
  const mine = ++seq
  const query: Record<string, string> = {}
  if (environment.value) query.environment = environment.value
  if (kind.value) query.kind = kind.value
  if (drift.value) query.drift = drift.value
  if (state.value !== 'active') query.state = state.value
  if (due.value) query.due = '1'
  const text = q.value?.trim()
  if (text) query.q = text
  router.replace({ query })
  try {
    const list = await api<InfraAsset[]>('/infra/assets', { query })
    if (mine !== seq) return
    assets.value = list
    loadError.value = null
  } catch (e) {
    if (mine === seq) loadError.value = e
  }
}
let timer: ReturnType<typeof setTimeout> | null = null
watch([environment, kind, drift, due], load)
// Rows of the other state never stand under the new choice, also when the load fails. Only an asset in use can be due.
watch(state, (s) => {
  assets.value = null
  if (s === 'retired' && due.value) due.value = false
  else void load()
})
// A link to this page while it is open (the menu, "Retired").
watch(() => route.query.state, (v) => {
  if (route.path === '/infra') state.value = pick(v, AssetState.options) ?? 'active'
})
const filtered = computed(() => !!(environment.value || kind.value || drift.value || q.value?.trim()))
watch(q, () => {
  if (timer) clearTimeout(timer)
  timer = setTimeout(load, 300)
})
// Said once, after deleting an asset for good on its page.
const deletedState = useState<string | null>('infraDeletedName', () => null)
const deletedName = ref(deletedState.value)
deletedState.value = null
const summary = ref<InfraChangeSummary>([])
const sshAccess = ref<InfraSshMe | null>(null)
onMounted(() => {
  void api<InfraSshMe>('/infra/ssh/me').then((a) => (sshAccess.value = a)).catch(() => {})
  void load()
  if (me.value?.isAdmin) void api<InfraChangeSummary>('/infra/changes/summary').then((s) => (summary.value = s)).catch(() => {})
})
onBeforeUnmount(() => timer && clearTimeout(timer))
</script>

<template>
  <div>
    <PageHeader :title="t('infra.title')">
      <template #actions>
        <v-btn v-if="me?.isAdmin" variant="tonal" prepend-icon="mdi-database-cog-outline" to="/infra/sources" data-testid="infra-sources-link">{{ t('infra.sources.title') }}</v-btn>
        <v-btn variant="tonal" prepend-icon="mdi-clipboard-list-outline" to="/infra/ops" data-testid="infra-ops-link">{{ t('infra.ops.list.title') }}</v-btn>
        <v-btn v-if="sshAccess?.canSeeVault" variant="tonal" prepend-icon="mdi-key-chain" to="/infra/vault" data-testid="infra-vault-link">{{ t('infra.vault.title') }}</v-btn>
        <v-btn v-if="sshAccess?.canManage" color="primary" prepend-icon="mdi-server-plus" to="/infra/add-server" data-testid="infra-add-server-link">{{ t('infra.addServer.title') }}</v-btn>
      </template>
      <template #meta>{{ t('infra.intro') }}</template>
    </PageHeader>

    <v-alert v-if="deletedName" type="success" variant="tonal" class="mb-4" role="status" closable :close-label="t('common.close')" data-testid="infra-deleted" @click:close="deletedName = null">{{ t('infra.done.deleted', { name: deletedName }) }}</v-alert>
    <v-card v-if="summary.length" class="mb-4" data-testid="infra-change-summary">
      <v-card-title class="text-subtitle-1">{{ t('infra.changes.summary.title') }}</v-card-title>
      <v-table density="compact">
        <thead>
          <tr>
            <th>{{ t('infra.changes.summary.project') }}</th>
            <th>{{ t('infra.changes.summary.prodChanges') }}</th>
            <th>{{ t('infra.changes.summary.urgent') }}</th>
            <th>{{ t('infra.changes.summary.mergedUnapproved') }}</th>
            <th>{{ t('infra.changes.summary.reviewsDue') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in summary" :key="r.projectId">
            <td><NuxtLink :to="`/projects/${r.projectId}?tab=infra`">{{ r.projectName }}</NuxtLink></td>
            <td>{{ r.prodChanges }}</td>
            <td :class="{ 'text-warning': r.urgent > 0 }">{{ r.urgent }}</td>
            <td :class="{ 'text-error': r.mergedUnapproved > 0 }">{{ r.mergedUnapproved }}</td>
            <td :class="{ 'text-error': r.reviewsDue > 0 }">{{ r.reviewsDue }}</td>
          </tr>
        </tbody>
      </v-table>
    </v-card>

    <div class="filters mb-4">
      <v-text-field v-model="q" :placeholder="t('infra.search')" prepend-inner-icon="mdi-magnify" hide-details clearable data-testid="infra-q" />
      <v-select v-model="environment" :items="envItems" :label="t('infra.field.environment')" hide-details clearable />
      <v-select v-model="kind" :items="kindItems" :label="t('infra.field.kind')" hide-details clearable />
      <v-select v-model="drift" :items="driftItems" :label="t('infra.field.drift')" hide-details clearable data-testid="infra-drift-filter" />
      <InfraStateSelect v-model="state" />
      <v-checkbox v-model="due" :disabled="state === 'retired'" :label="t('infra.filter.due')" density="compact" hide-details />
    </div>

    <ErrorState v-if="loadError && !assets" :error="loadError" @retry="load" />
    <SkeletonList v-else-if="!assets" :rows="6" />
    <EmptyState v-else-if="!assets.length && state === 'retired'" icon="mdi-archive-outline" :title="t(filtered ? 'infra.retired.noMatch' : 'infra.retired.empty')" :text="t(filtered ? 'infra.retired.noMatchHint' : 'infra.retired.emptyHint')" data-testid="infra-retired-empty" />
    <EmptyState v-else-if="!assets.length" icon="mdi-server-network-outline" :title="t('infra.emptyAll')" :text="t('infra.emptyAllHint')" data-testid="infra-list-empty" />
    <v-card v-else>
      <ul class="asset-list" data-testid="infra-list">
        <li v-for="a in assets" :key="a.id">
          <NuxtLink :to="`/infra/assets/${a.id}`" class="asset-row">
            <v-icon :icon="KIND_ICONS[a.kind]" size="20" class="asset-row__icon" :aria-label="t(`infra.kind.${a.kind}`)" />
            <div class="asset-row__main">
              <div class="font-weight-medium">{{ a.name }}<span v-if="a.title" class="text-medium-emphasis font-weight-regular"> · {{ a.title }}</span></div>
              <div class="text-caption text-medium-emphasis">
                {{ t(`infra.kind.${a.kind}`) }} · {{ t(`infra.env.${a.environment}`) }}
                <template v-if="a.projects.length"> · {{ a.projects.map((p) => p.projectName).join(', ') }}</template>
                <template v-else> · {{ t('infra.unassigned') }}</template>
                <template v-if="headlineFacts(a)"> · {{ headlineFacts(a) }}</template>
                <span v-if="a.retiredAt" :title="dateTime(a.retiredAt)" data-testid="infra-retired-at"> · {{ t('infra.retired.when', { when: relative(a.retiredAt) }) }}</span>
              </div>
            </div>
            <InfraChips :asset="a" />
          </NuxtLink>
        </li>
      </ul>
    </v-card>
  </div>
</template>

<style scoped>
.filters { display: grid; grid-template-columns: minmax(200px, 2fr) repeat(4, minmax(140px, 1fr)) auto; gap: 12px; align-items: center; }
/* Five controls beside the search cut their values short on a laptop: the search has its own line there. */
@media (max-width: 1439px) { .filters { grid-template-columns: repeat(4, minmax(0, 1fr)) auto; } .filters > :first-child { grid-column: 1 / -1; } }
@media (max-width: 959px) { .filters { grid-template-columns: repeat(2, minmax(0, 1fr)); } .filters > :first-child { grid-column: 1 / -1; } }
.asset-list { list-style: none; margin: 0; padding: 0; }
.asset-list li + li { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.asset-row { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; padding: 10px 16px; color: inherit; text-decoration: none; }
.asset-row:hover { background: rgba(var(--v-theme-primary), .04); }
.asset-row:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: -2px; }
.asset-row__icon { color: rgb(var(--v-theme-primary)); flex: none; }
.asset-row__main { flex: 1 1 240px; min-width: 0; overflow-wrap: anywhere; }
</style>
