<script setup lang="ts">
import type { DepartmentStatus, OwnerUnitBackfill, Project, ProjectListItem } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { projectName, projectRows, SHARED_SPACE_ICON } from '~/utils/projects'
import { unitOptions } from '~/utils/ownerUnits'

const { t, locale } = useI18n()
const { me } = useMe()
const api = useApi()
const { dateTime, relative } = useDateFormat()
const { width } = useDisplay()
const stacked = computed(() => width.value < 1024)

const projects = ref<ProjectListItem[]>([])
const status = ref<DepartmentStatus | null>(null)
const loaded = ref(false)
const error = ref('')
const loadFailure = ref<unknown>(null)
const createError = ref('')
const dialog = ref(false)
const form = reactive({ name: '', description: '', ownerUnitId: null as string | null })
const tab = ref<'active' | 'archived'>('active')
// 1.108.0: the unit filter (sub-units included), remembered per person on this browser.
const { unit, ready: unitReady, units, state: unitState } = useUnitFilter('projects')
const { mine: myUnit } = useOrgUnits()
// 1.113.4: every row says its unit (or that it has none, with "set" for its PMs and admins); admins get a notice that
// says what to do while there is no unit to pick, or how many projects still have none (and fill them from the PMs).
const unitFor = ref<ProjectListItem | null>(null)
const unitOpen = ref(false)
function setUnit(p: ProjectListItem) {
  unitFor.value = p
  unitOpen.value = true
}
const canSetUnits = computed(() => unitState.value === 'ready')
const unitless = computed(() => projects.value.filter((p) => !p.ownerUnit && p.status !== 'archived').length)
const filling = ref(false)
const filled = ref<OwnerUnitBackfill | null>(null)
async function fillFromPms() {
  filling.value = true
  try {
    filled.value = await api<OwnerUnitBackfill>('/org-units/backfill', { method: 'POST' })
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    filling.value = false
  }
}
const createUnits = computed(() => unitOptions(units.value, locale.value, { openOnly: true }))

let seq = 0
async function load() {
  const mine = ++seq
  try {
    // Health and counts come from the department status; the list still shows without it.
    const [list, s] = await Promise.all([
      api<ProjectListItem[]>('/projects', { query: unit.value ? { unit: unit.value } : {} }),
      api<DepartmentStatus>('/status').catch(() => null),
    ])
    if (mine !== seq) return
    projects.value = list
    status.value = s
    loaded.value = true
    error.value = ''
  } catch (e) {
    if (mine !== seq) return
    error.value = t(errorKey(e))
    loadFailure.value = e
  }
}

async function create() {
  createError.value = ''
  try {
    const p = await api<Project>('/projects', { method: 'POST', body: { name: form.name, description: form.description, ownerUnitId: form.ownerUnitId } })
    dialog.value = false
    form.name = ''
    form.description = ''
    await navigateTo(`/projects/${p.id}`)
  } catch {
    createError.value = t('common.error')
  }
}

const rows = computed(() => projectRows(projects.value, status.value?.projects ?? []))
const shown = computed(() => rows.value[tab.value])
const pms = (p: ProjectListItem) => (p.pmNames.length ? p.pmNames.join(', ') : t(p.kind === 'shared' ? 'shared.noCoordinator' : 'projects.list.noPm'))

// The create dialog starts on the creator's own unit.
watch(dialog, (open) => {
  if (open && !form.name && !form.description) form.ownerUnitId = myUnit.value
})
watch(unitReady, (ok) => ok && load())
watch(unit, () => unitReady.value && load())
</script>

<template>
  <div>
    <PageHeader :title="t('projects.title')">
      <template #actions>
        <ProjectUnitFilter v-model="unit" :units="units" :state="unitState" />
        <v-btn v-if="me?.isAdmin" color="primary" prepend-icon="mdi-plus" data-testid="create-project" @click="dialog = true">{{ t('projects.create') }}</v-btn>
      </template>
      <template v-if="loaded && rows.archived.length" #tabs>
        <v-tabs v-model="tab" density="compact" color="primary" data-testid="projects-tabs">
          <v-tab value="active" data-testid="projects-tab-active">{{ t('projects.list.active') }}<span class="count-pill ml-2">{{ rows.active.length }}</span></v-tab>
          <v-tab value="archived" data-testid="projects-tab-archived">{{ t('projects.list.archived') }}<span class="count-pill ml-2">{{ rows.archived.length }}</span></v-tab>
        </v-tabs>
      </template>
    </PageHeader>

    <ProjectUnitsNotice
      v-if="me?.isAdmin && loaded && unitState"
      :state="unitState"
      :unitless="unitless"
      :filling="filling"
      :filled="filled"
      class="mb-4"
      @fill="fillFromPms"
    />
    <ErrorState v-if="error && !loaded" :error="loadFailure" class="mb-4" data-testid="load-error" @retry="load" />
    <v-card v-else-if="!loaded" data-testid="projects-loading"><SkeletonList :rows="5" /></v-card>
    <EmptyState
      v-else-if="!shown.length"
      icon="mdi-folder-outline"
      :title="unit ? t('units.emptyFiltered') : tab === 'archived' ? t('projects.list.emptyArchived') : t('projects.empty')"
      :text="unit ? t('units.emptyFilteredText') : tab === 'archived' ? undefined : t('projects.list.emptyText')"
      data-testid="projects-empty"
    >
      <v-btn v-if="unit" variant="tonal" prepend-icon="mdi-filter-remove-outline" data-testid="unit-filter-clear" @click="unit = null">{{ t('units.clear') }}</v-btn>
      <v-btn v-else-if="me?.isAdmin && tab === 'active'" color="primary" prepend-icon="mdi-plus" @click="dialog = true">{{ t('projects.create') }}</v-btn>
    </EmptyState>

    <v-card v-else data-testid="projects-list">
      <v-table v-if="!stacked" class="projects-table">
        <thead>
          <tr>
            <th>{{ t('projects.list.cols.name') }}</th>
            <th>{{ t('projects.list.cols.health') }}</th>
            <th>{{ t('units.owner') }}</th>
            <th>{{ t('projects.list.cols.pm') }}</th>
            <th class="text-right">{{ t('projects.list.cols.active') }}</th>
            <th class="text-right">{{ t('projects.list.cols.overdue') }}</th>
            <th>{{ t('projects.list.cols.lastActivity') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in shown" :key="r.project.id" :data-project="r.project.id" :class="{ 'projects-table__shared': r.project.kind === 'shared' }" data-testid="project-row">
            <td class="projects-table__name">
              <v-icon v-if="r.project.kind === 'shared'" :icon="SHARED_SPACE_ICON" size="18" color="primary" class="mr-1" aria-hidden="true" />
              <NuxtLink :to="`/projects/${r.project.id}`" class="row-link">{{ projectName(r.project, locale) }}</NuxtLink>
              <v-chip v-if="r.project.kind === 'shared'" size="x-small" color="primary" variant="tonal" class="ml-2" data-testid="shared-chip">{{ t('shared.chip') }}</v-chip>
              <div v-if="r.project.description" class="projects-table__desc text-caption text-medium-emphasis">{{ r.project.description }}</div>
            </td>
            <td>
              <StatusHealthChip v-if="r.status" :health="r.status.health" />
              <StatusChip v-else-if="r.project.status === 'archived'" kind="project" value="archived" />
            </td>
            <td data-testid="project-unit-cell">
              <ProjectUnitChip v-if="r.project.ownerUnit || (r.project.canManage && canSetUnits)" :unit="r.project.ownerUnit" :editable="r.project.canManage && canSetUnits" @edit="setUnit(r.project)" />
              <span v-else class="text-caption text-medium-emphasis" data-testid="project-unit-none">{{ t('units.none') }}</span>
            </td>
            <td class="text-body-2">{{ pms(r.project) }}</td>
            <td class="text-right">{{ r.status?.activeItems ?? '–' }}</td>
            <td class="text-right" :class="{ 'text-error font-weight-medium': (r.status?.overdueItems ?? 0) > 0 }">{{ r.status?.overdueItems ?? '–' }}</td>
            <td class="text-body-2 text-medium-emphasis">
              <span v-if="r.project.lastActivityAt" :title="dateTime(r.project.lastActivityAt)">{{ relative(r.project.lastActivityAt) }}</span>
              <span v-else>{{ t('projects.list.noActivity') }}</span>
            </td>
          </tr>
        </tbody>
      </v-table>
      <ul v-else class="projects-stack">
        <li v-for="r in shown" :key="r.project.id" :data-project="r.project.id" data-testid="project-row">
          <div class="d-flex align-start ga-2">
            <v-icon v-if="r.project.kind === 'shared'" :icon="SHARED_SPACE_ICON" size="18" color="primary" aria-hidden="true" />
            <NuxtLink :to="`/projects/${r.project.id}`" class="row-link flex-grow-1">{{ projectName(r.project, locale) }}</NuxtLink>
            <v-chip v-if="r.project.kind === 'shared'" size="x-small" color="primary" variant="tonal">{{ t('shared.chip') }}</v-chip>
            <StatusHealthChip v-if="r.status" :health="r.status.health" />
          </div>
          <ProjectUnitChip v-if="r.project.ownerUnit || (r.project.canManage && canSetUnits)" :unit="r.project.ownerUnit" :editable="r.project.canManage && canSetUnits" class="mt-1" @edit="setUnit(r.project)" />
          <div v-if="r.project.description" class="projects-table__desc text-caption text-medium-emphasis">{{ r.project.description }}</div>
          <div class="projects-stack__meta text-caption text-medium-emphasis">
            <span><v-icon icon="mdi-account-tie-outline" size="14" aria-hidden="true" /> {{ pms(r.project) }}</span>
            <span v-if="r.status">{{ t('projects.list.cols.active') }} {{ r.status.activeItems }}</span>
            <span v-if="r.status" :class="{ 'text-error': r.status.overdueItems > 0 }">{{ t('projects.list.cols.overdue') }} {{ r.status.overdueItems }}</span>
            <span v-if="r.project.lastActivityAt">{{ relative(r.project.lastActivityAt) }}</span>
          </div>
        </li>
      </ul>
    </v-card>

    <ProjectOwnerUnitDialog v-if="unitFor" v-model="unitOpen" :project="{ id: unitFor.id, ownerUnitId: unitFor.ownerUnit?.id ?? null }" @changed="load" />

    <AppDialog v-model="dialog" :title="t('projects.list.createTitle')" :dirty="!!form.name.trim() || !!form.description.trim()" data-testid="create-project-dialog">
      <v-alert v-if="createError" type="error" variant="tonal" density="compact" class="mb-3">{{ createError }}</v-alert>
      <v-text-field v-model="form.name" :label="t('projects.name')" autofocus class="mb-3" />
      <v-textarea v-model="form.description" :label="t('projects.description')" rows="3" class="mb-3" />
      <v-select
        v-if="createUnits.length"
        v-model="form.ownerUnitId"
        :items="createUnits"
        item-title="title"
        item-value="value"
        :label="t('units.owner')"
        :placeholder="t('units.none')"
        :hint="t('units.createHint')"
        persistent-hint
        persistent-placeholder
        clearable
        data-testid="create-project-unit"
      >
        <template #item="{ props: itemProps, item }">
          <v-list-item v-bind="itemProps" :title="undefined" :style="{ paddingInlineStart: `${16 + item.raw.depth * 16}px` }">
            <span>{{ item.raw.title }}</span><span class="text-caption text-medium-emphasis"> · {{ item.raw.code }}</span>
          </v-list-item>
        </template>
      </v-select>
      <template #actions>
        <v-btn variant="text" @click="dialog = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!form.name.trim()" @click="create">{{ t('projects.create') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>

<style scoped>
.projects-table__name { min-width: 260px; padding-top: 8px !important; padding-bottom: 8px !important; }
.projects-table__desc { display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; max-width: 560px; }
.projects-table :deep(th) { white-space: nowrap; }
.projects-table__shared { background: rgba(var(--v-theme-primary), .04); }
.projects-stack { list-style: none; margin: 0; padding: 0; }
.projects-stack li { padding: 12px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); min-width: 0; }
.projects-stack li:first-child { border-top: 0; }
.projects-stack__meta { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 6px; }
</style>
