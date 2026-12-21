<script setup lang="ts">
import type { DirectoryCard } from '@yoda/shared'
import { CONTRACT_KIND_LABEL, directoryGroups, RELATION_KIND_ICON } from '~/utils/relations'

/**
 * ทำเนียบโครงการ (work across projects phase A, 1.104.0, D5): every active project's card for staff: description, PMs,
 * contacts, the packages it publishes, its API kinds, its latest release and its relations. Search by name, alias,
 * package or GraphQL type. A project page stays with its members; the card is all others see.
 */
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()

const cards = ref<DirectoryCard[] | null>(null)
const error = ref('')
const failure = ref<unknown>(null)
const q = ref(typeof route.query.q === 'string' ? route.query.q : '')
// 1.108.0: the unit filter (sub-units included), remembered per person on this browser.
const { unit, ready: unitReady, units, state: unitState } = useUnitFilter('directory')
let seq = 0

async function load() {
  const mine = ++seq
  try {
    const query: Record<string, string> = {}
    if (q.value.trim()) query.q = q.value.trim()
    if (unit.value) query.unit = unit.value
    const res = await api<DirectoryCard[]>('/directory', { query })
    if (mine !== seq) return
    cards.value = res
    error.value = ''
  } catch (e) {
    if (mine !== seq) return
    error.value = t(errorKey(e))
    failure.value = e
  }
}
let timer: ReturnType<typeof setTimeout> | null = null
watch(q, (v) => {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    router.replace({ query: v.trim() ? { q: v.trim() } : {} })
    load()
  }, 250)
})
onBeforeUnmount(() => timer && clearTimeout(timer))
watch(unitReady, (ok) => ok && load())
watch(unit, () => unitReady.value && load())

const groups = computed(() => (q.value.trim() || unit.value ? null : directoryGroups(cards.value ?? [])))
const openCard = ref<DirectoryCard | null>(null)
const cardOpen = computed({ get: () => !!openCard.value, set: (v) => { if (!v) openCard.value = null } })
// Work across projects (1.109.0): ส่งคำขอ from a directory card, from one of the person's projects.
const xpTo = ref<{ id: string; name: string } | null>(null)
const xpSent = ref('')
function askProject(c: DirectoryCard) {
  xpTo.value = { id: c.id, name: c.name }
  openCard.value = null
}
</script>

<template>
  <div>
    <PageHeader :title="t('xp.directory.title')">
      <template #meta><span class="text-body-2 text-medium-emphasis">{{ t('xp.directory.sub') }}</span></template>
    </PageHeader>
    <div class="dir-filters mb-4">
      <v-text-field
        v-model="q"
        :placeholder="t('xp.directory.search')"
        prepend-inner-icon="mdi-magnify"
        density="compact"
        clearable
        hide-details
        class="dir-search"
        data-testid="dir-search"
        @click:clear="q = ''"
      />
      <ProjectUnitFilter v-model="unit" :units="units" :state="unitState" />
    </div>
    <ErrorState v-if="error && !cards" :error="failure" @retry="load" />
    <v-card v-else-if="!cards"><SkeletonList :rows="4" /></v-card>
    <EmptyState v-else-if="!cards.length" icon="mdi-book-search-outline" :title="t('xp.directory.empty')" :text="unit ? t('units.emptyFilteredText') : t('xp.directory.emptyHint')" data-testid="dir-empty">
      <v-btn v-if="unit" variant="tonal" prepend-icon="mdi-filter-remove-outline" @click="unit = null">{{ t('units.clear') }}</v-btn>
    </EmptyState>
    <template v-else>
      <template v-for="part in (groups ? [{ key: 'mine', list: groups.mine }, { key: 'others', list: groups.others }] : [{ key: 'found', list: cards }])" :key="part.key">
        <h2 v-if="part.list.length && groups" class="text-subtitle-2 text-medium-emphasis mb-2 mt-2">{{ t(`xp.directory.${part.key}`) }}</h2>
        <div class="dir-grid mb-4">
          <v-card v-for="c in part.list" :key="c.id" class="dir-card" link data-testid="dir-card" @click="openCard = c">
            <v-card-title class="text-subtitle-1 d-flex align-center ga-2">
              <span class="text-truncate">{{ c.name }}</span>
              <v-chip v-if="c.member" size="x-small" color="primary" variant="tonal">{{ t('xp.directory.member') }}</v-chip>
              <v-chip v-if="c.unlisted" size="x-small" variant="outlined">{{ t('xp.surface.unlisted') }}</v-chip>
            </v-card-title>
            <div v-if="c.ownerUnit" class="px-4"><ProjectUnitChip :unit="c.ownerUnit" /></div>
            <v-card-subtitle v-if="c.matched" class="dir-matched" data-testid="dir-matched"><v-icon icon="mdi-magnify" size="14" aria-hidden="true" /> {{ c.matched }}</v-card-subtitle>
            <v-card-text class="pt-2">
              <p v-if="c.description" class="dir-desc text-body-2 mb-2">{{ c.description }}</p>
              <div class="text-caption text-medium-emphasis mb-1">
                <v-icon icon="mdi-account-tie-outline" size="14" aria-hidden="true" /> {{ c.pms.length ? c.pms.map(p => p.name).join(', ') : t('projects.meta.noPm') }}
              </div>
              <div class="d-flex flex-wrap ga-1">
                <v-chip v-for="p in c.packages.slice(0, 3)" :key="p.name" size="x-small" prepend-icon="mdi-package-variant-closed">{{ p.name }}</v-chip>
                <v-chip v-for="k in c.apiKinds" :key="k" size="x-small" prepend-icon="mdi-api">{{ CONTRACT_KIND_LABEL[k] }}</v-chip>
                <v-chip v-if="c.latestVersion" size="x-small" variant="outlined" prepend-icon="mdi-tag-outline">{{ c.latestVersion }}</v-chip>
                <v-chip v-if="c.relations.length" size="x-small" variant="outlined" prepend-icon="mdi-link-variant">{{ t('xp.directory.relations', { n: c.relations.length }) }}</v-chip>
              </div>
            </v-card-text>
          </v-card>
        </div>
      </template>
    </template>

    <AppDialog v-model="cardOpen" :title="openCard?.name" data-testid="dir-card-dialog">
      <template v-if="openCard">
        <p v-if="openCard.description" class="text-body-2 mb-3">{{ openCard.description }}</p>
        <dl class="dir-facts">
          <dt>{{ t('units.owner') }}</dt>
          <dd><ProjectUnitChip v-if="openCard.ownerUnit" :unit="openCard.ownerUnit" size="small" /><span v-else>–</span></dd>
          <dt>{{ t('xp.directory.pms') }}</dt>
          <dd>{{ openCard.pms.map(p => p.name).join(', ') || '–' }}</dd>
          <dt>{{ t('xp.surface.contacts') }}</dt>
          <dd>{{ openCard.contacts.map(p => p.name).join(', ') || t('xp.surface.contactsDefault') }}</dd>
          <template v-if="openCard.aliases.length">
            <dt>{{ t('xp.directory.aliases') }}</dt>
            <dd>{{ openCard.aliases.join(', ') }}</dd>
          </template>
          <dt>{{ t('xp.surface.packages') }}</dt>
          <dd>
            <div v-for="p in openCard.packages" :key="p.name">
              <code>{{ p.name }}</code>
              <span class="text-caption text-medium-emphasis"> · {{ t(`xp.directory.source.${p.source}`) }}</span>
              <div v-if="p.alsoBy.length" class="text-caption text-warning" data-testid="dir-also-by">
                <v-icon icon="mdi-alert-outline" size="14" /> {{ t('xp.directory.alsoBy', { names: p.alsoBy.map((o) => o.name).join(', ') }) }}
              </div>
            </div>
            <span v-if="!openCard.packages.length">–</span>
          </dd>
          <dt>{{ t('xp.surface.apis') }}</dt>
          <dd>{{ openCard.apiKinds.map(k => CONTRACT_KIND_LABEL[k]).join(', ') || '–' }}</dd>
          <dt>{{ t('xp.directory.latest') }}</dt>
          <dd>{{ openCard.latestVersion ?? '–' }}</dd>
          <dt>{{ t('xp.directory.linked') }}</dt>
          <dd>
            <div v-for="r in openCard.relations" :key="`${r.project.id}-${r.kind}`">
              <v-icon :icon="RELATION_KIND_ICON[r.kind]" size="14" aria-hidden="true" /> {{ t(`xp.direction.${r.direction}`, { name: r.project.name }) }} <span class="text-medium-emphasis">· {{ t(`xp.kind.${r.kind}`) }}</span>
            </div>
            <span v-if="!openCard.relations.length">–</span>
          </dd>
        </dl>
        <v-alert v-if="openCard.openToConsumers" type="info" variant="tonal" density="compact" class="mt-3">{{ t('xp.directory.openNote') }}</v-alert>
      </template>
      <template #actions>
        <v-btn v-if="openCard?.member" variant="text" color="primary" :to="`/projects/${openCard.id}?tab=relations`">{{ t('xp.directory.openProject') }}</v-btn>
        <v-btn v-if="openCard" variant="text" color="primary" prepend-icon="mdi-book-open-variant" :to="`/directory/${openCard.id}`" data-testid="dir-card-surface">{{ t('xp.surfacePage.open') }}</v-btn>
        <v-btn v-if="openCard" variant="text" color="primary" prepend-icon="mdi-send-outline" data-testid="dir-card-ask" @click="askProject(openCard)">{{ t('xp.send.open') }}</v-btn>
        <v-spacer />
        <v-btn variant="flat" color="primary" @click="openCard = null">{{ t('common.close') }}</v-btn>
      </template>
    </AppDialog>
    <XpRequestDialog
      :model-value="!!xpTo"
      :draft="xpTo ? { toProjectId: xpTo.id, toProjectName: xpTo.name } : null"
      @update:model-value="v => { if (!v) xpTo = null }"
      @sent="r => (xpSent = t('xp.send.sent', { number: `R-${r.number}`, project: r.toProjectName }))"
    />
    <v-snackbar :model-value="!!xpSent" color="success" timeout="4000" @update:model-value="v => { if (!v) xpSent = '' }">{{ xpSent }}</v-snackbar>
  </div>
</template>

<style scoped>
.dir-filters { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 12px; }
.dir-search { max-width: 560px; flex: 1 1 320px; }
.dir-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; }
.dir-card { min-width: 0; }
.dir-desc { display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.dir-matched { white-space: normal; color: rgb(var(--v-theme-primary)) !important; opacity: 1; }
.dir-facts { display: grid; grid-template-columns: max-content 1fr; gap: 8px 16px; margin: 0; font-size: 14px; }
.dir-facts dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.dir-facts dd { margin: 0; overflow-wrap: anywhere; }
@media (max-width: 599px) { .dir-facts { grid-template-columns: 1fr; } }
</style>
