<script setup lang="ts">
import { TimeCategory, type TimeEntry, type TimesheetScope, type TimesheetSettings, type TimesheetTeam } from '@yoda/shared'
import { addDays, categoryLabel, entryWhat, exportPath, hoursText, mondayOf, monthRange, pivot, timesheetError, type PivotKind } from '~/utils/timesheet'
import { bangkokToday } from '~/utils/status'

/**
 * The team view of บันทึกงาน (1.66.0, §3.5, §7): PMs see their projects' rows, stream leads their streams', admins
 * everyone's (and each admin read is recorded, D12). Hours by two keys, the rows themselves, and exports. Private
 * notes never show here.
 */
definePageMeta({ crumbs: [{ key: 'timesheet.title', to: '/timesheet' }, { key: 'timesheet.team.title' }] })

const { t, locale } = useI18n()
const api = useApi()
const { dateShort, month: fmtMonth } = useDateFormat()
const { downloadPath } = useUpload()

const scope = ref<TimesheetScope | null>(null)
const scopeError = ref<unknown>(null)
const data = ref<TimesheetTeam | null>(null)
const loadError = ref('')
const loading = ref(false)

const month = monthRange(bangkokToday())
const from = ref(month.from)
const to = ref(month.to)
const projectId = ref<string | null>(null)
const streamId = ref<string | null>(null)
const personId = ref<string | null>(null)
const category = ref<TimeCategory | null>(null)
const pivotKind = ref<PivotKind>('personProject')
const ROWS_SHOWN = 200

const query = computed(() => ({
  from: from.value,
  to: to.value,
  projectId: projectId.value ?? undefined,
  streamId: streamId.value ?? undefined,
  personId: personId.value ?? undefined,
  category: category.value ?? undefined,
}))

let seq = 0
async function load() {
  if (!scope.value?.canViewTeam || !from.value || !to.value || from.value > to.value) return
  const mine = ++seq
  loading.value = true
  try {
    const d = await api<TimesheetTeam>('/timesheet/team', { query: query.value })
    if (mine !== seq) return
    data.value = d
    loadError.value = ''
  } catch (e) {
    if (mine === seq) loadError.value = timesheetError(e, t)
  } finally {
    if (mine === seq) loading.value = false
  }
}
let timer: ReturnType<typeof setTimeout> | null = null
watch(query, () => {
  if (timer) clearTimeout(timer)
  timer = setTimeout(load, 300)
})
onBeforeUnmount(() => { if (timer) clearTimeout(timer) })

async function loadScope() {
  try {
    scope.value = await api<TimesheetScope>('/timesheet/scope')
    scopeError.value = null
    await load()
  } catch (e) {
    scopeError.value = e
  }
}
onMounted(loadScope)

const none = computed(() => t('timesheet.notLinked'))
const entries = computed(() => data.value?.entries ?? [])
const table = computed(() => pivot(entries.value, pivotKind.value, { locale: locale.value, none: none.value, week: m => t('timesheet.team.weekOf', { date: dateShort(`${m}T12:00:00+07:00`) }) }))
const pivots = computed(() => (['personProject', 'projectCategory', 'weekPerson'] as const).map(k => ({ value: k, title: t(`timesheet.team.pivot.${k}`) })))
const categories = computed(() => TimeCategory.options.map(c => ({ value: c, title: categoryLabel(c, locale.value) })))
const streamOptions = computed(() => (scope.value?.streams ?? []).filter(s => !projectId.value || s.projectId === projectId.value).map(s => ({ value: s.id, title: `${s.projectName} · ${s.name}` })))

function setRange(kind: 'week' | 'month' | 'lastMonth') {
  const today = bangkokToday()
  if (kind === 'week') {
    from.value = mondayOf(today)
    to.value = addDays(from.value, 6)
  } else {
    const base = kind === 'month' ? today : addDays(monthRange(today).from, -1)
    const r = monthRange(base)
    from.value = r.from
    to.value = r.to
  }
}

const exporting = ref<string | null>(null)
async function exportFile(format: 'csv' | 'xlsx') {
  exporting.value = format
  loadError.value = ''
  try {
    await downloadPath(exportPath(format, 'team', query.value), `timesheet-team-${from.value}-${to.value}.${format}`)
  } catch {
    loadError.value = t('timesheet.exportFailed')
  } finally {
    exporting.value = null
  }
}

// An admin corrects someone's row (any date; links checked as that person sees them; recorded and shown to them).
const editing = ref<TimeEntry | null>(null)
function corrected() {
  editing.value = null
  void load()
}

// Department settings (admins): the reminder default and the edit window.
const settings = ref<TimesheetSettings | null>(null)
const settingsBusy = ref(false)
const settingsNotice = ref('')
const settingsError = ref('')
watch(() => scope.value?.admin, (admin) => {
  if (admin) api<TimesheetSettings>('/admin/timesheet-settings').then((s) => { settings.value = { ...s } }).catch(() => { settings.value = null })
})
const windowValid = computed(() => !!settings.value && Number.isInteger(Number(settings.value.editWindowDays)) && Number(settings.value.editWindowDays) >= 1 && Number(settings.value.editWindowDays) <= 365)
async function saveSettings() {
  if (!settings.value || !windowValid.value) return
  settingsBusy.value = true
  settingsNotice.value = ''
  settingsError.value = ''
  try {
    settings.value = await api<TimesheetSettings>('/admin/timesheet-settings', { method: 'PUT', body: { reminderDefault: settings.value.reminderDefault, editWindowDays: Number(settings.value.editWindowDays) } })
    settingsNotice.value = t('timesheet.saved')
  } catch (e) {
    settingsError.value = timesheetError(e, t)
  } finally {
    settingsBusy.value = false
  }
}
</script>

<template>
  <div data-testid="timesheet-team-page">
    <PageHeader :title="t('timesheet.team.title')">
      <template #actions>
        <v-btn to="/timesheet" variant="outlined" prepend-icon="mdi-arrow-left">{{ t('timesheet.team.mine') }}</v-btn>
        <v-menu v-if="scope?.canViewTeam">
          <template #activator="{ props: p }">
            <v-btn v-bind="p" variant="outlined" prepend-icon="mdi-download-outline" :loading="!!exporting" :disabled="!entries.length || !!data?.truncated" data-testid="team-export">{{ t('timesheet.export') }}</v-btn>
          </template>
          <v-list density="compact">
            <v-list-item prepend-icon="mdi-microsoft-excel" :title="t('timesheet.exportXlsx')" data-testid="team-export-xlsx" @click="exportFile('xlsx')" />
            <v-list-item prepend-icon="mdi-file-delimited-outline" :title="t('timesheet.exportCsv')" data-testid="team-export-csv" @click="exportFile('csv')" />
          </v-list>
        </v-menu>
      </template>
      <template #meta>
        <span>{{ scope?.admin ? t('timesheet.team.hintAdmin') : t('timesheet.team.hint') }}</span>
      </template>
    </PageHeader>

    <ErrorState v-if="scopeError" :error="scopeError" @retry="loadScope" />
    <v-card v-else-if="!scope"><SkeletonList :rows="3" /></v-card>
    <EmptyState v-else-if="!scope.canViewTeam" icon="mdi-account-lock-outline" :title="t('timesheet.team.noAccess')" :text="t('timesheet.team.noAccessText')" data-testid="team-no-access" />
    <template v-else>
      <v-card class="mb-4">
        <div class="card-body ts-filters" data-testid="team-filters">
          <v-text-field v-model="from" type="date" :label="t('timesheet.team.from')" density="compact" hide-details />
          <v-text-field v-model="to" type="date" :label="t('timesheet.team.to')" density="compact" hide-details />
          <v-autocomplete v-model="projectId" :items="scope.projects.map(p => ({ value: p.id, title: p.name }))" :label="t('timesheet.dialog.project')" density="compact" hide-details clearable />
          <v-autocomplete v-if="streamOptions.length" v-model="streamId" :items="streamOptions" :label="t('timesheet.team.stream')" density="compact" hide-details clearable />
          <v-autocomplete v-model="personId" :items="scope.people.map(p => ({ value: p.id, title: p.name }))" :label="t('timesheet.team.person')" density="compact" hide-details clearable />
          <v-select v-model="category" :items="categories" :label="t('timesheet.dialog.category')" density="compact" hide-details clearable />
        </div>
        <div class="card-body pt-0 d-flex flex-wrap ga-2">
          <v-chip size="small" variant="outlined" @click="setRange('week')">{{ t('timesheet.team.thisWeek') }}</v-chip>
          <v-chip size="small" variant="outlined" @click="setRange('month')">{{ fmtMonth(bangkokToday().slice(0, 7)) }}</v-chip>
          <v-chip size="small" variant="outlined" @click="setRange('lastMonth')">{{ t('timesheet.team.lastMonth') }}</v-chip>
        </div>
      </v-card>

      <v-alert v-if="loadError" type="error" variant="tonal" density="compact" class="mb-4" data-testid="team-error">{{ loadError }}</v-alert>
      <v-alert v-if="data?.truncated" type="warning" variant="tonal" density="compact" class="mb-4" data-testid="team-truncated">{{ t('timesheet.team.truncated', { n: data.totalRows, h: hoursText(data.totalMinutes) }) }}</v-alert>

      <v-card class="mb-4" data-testid="team-pivot">
        <div class="card-head">
          <h2>{{ t('timesheet.team.hours') }}<span class="count-pill ml-2" data-testid="team-total">{{ hoursText(data?.totalMinutes ?? table.total) }}</span></h2>
          <v-select v-model="pivotKind" :items="pivots" density="compact" hide-details variant="outlined" class="ts-pivot-select" :aria-label="t('timesheet.team.pivotLabel')" data-testid="team-pivot-kind" />
        </div>
        <v-progress-linear v-if="loading" indeterminate color="primary" height="2" />
        <EmptyState v-if="!entries.length && !loading" data-testid="team-empty" icon="mdi-clock-outline" :title="t('timesheet.team.empty')" />
        <p v-else-if="data?.truncated" class="card-body text-body-2 text-medium-emphasis mb-0" data-testid="team-pivot-cut">{{ t('timesheet.team.pivotCut') }}</p>
        <div v-else class="ts-scroll">
          <v-table density="compact" class="ts-grid">
            <thead>
              <tr>
                <th />
                <th v-for="c in table.cols" :key="c" class="text-end">{{ c }}</th>
                <th class="text-end">{{ t('timesheet.sum') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in table.rows" :key="r" data-testid="team-pivot-row">
                <td class="ts-what">{{ r }}</td>
                <td v-for="c in table.cols" :key="c" class="text-end" :class="{ 'text-disabled': !table.cell(r, c) }">{{ hoursText(table.cell(r, c)) }}</td>
                <td class="text-end font-weight-medium">{{ hoursText(table.rowTotal(r)) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <th>{{ t('timesheet.sum') }}</th>
                <th v-for="c in table.cols" :key="c" class="text-end">{{ hoursText(table.colTotal(c)) }}</th>
                <th class="text-end">{{ hoursText(table.total) }}</th>
              </tr>
            </tfoot>
          </v-table>
        </div>
      </v-card>

      <v-card v-if="entries.length" data-testid="team-entries">
        <div class="card-head">
          <h2>{{ t('timesheet.team.rows') }}<span class="count-pill ml-2">{{ entries.length }}</span></h2>
          <span v-if="entries.length > ROWS_SHOWN" class="text-caption text-medium-emphasis">{{ t('timesheet.team.rowsShown', { n: ROWS_SHOWN }) }}</span>
        </div>
        <div class="ts-scroll">
          <v-table density="compact" class="ts-grid">
            <thead>
              <tr>
                <th>{{ t('timesheet.dialog.date') }}</th>
                <th>{{ t('timesheet.team.person') }}</th>
                <th>{{ t('timesheet.what') }}</th>
                <th>{{ t('timesheet.dialog.category') }}</th>
                <th>{{ t('timesheet.dialog.description') }}</th>
                <th class="text-end">{{ t('timesheet.dialog.hours') }}</th>
                <th v-if="scope.admin" />
              </tr>
            </thead>
            <tbody>
              <tr v-for="e in entries.slice(0, ROWS_SHOWN)" :key="e.id" data-testid="team-entry">
                <td>{{ dateShort(`${e.date}T12:00:00+07:00`) }}</td>
                <td>{{ e.personName }}</td>
                <td class="ts-what">{{ entryWhat(e, none) }}</td>
                <td>{{ categoryLabel(e.category, locale) }}</td>
                <td class="ts-what">{{ e.description }}</td>
                <td class="text-end">{{ hoursText(e.minutes) }}</td>
                <td v-if="scope.admin" class="text-end">
                  <v-btn icon="mdi-pencil-outline" size="x-small" variant="text" :aria-label="t('timesheet.team.correct', { name: e.personName })" data-testid="team-entry-edit" @click="editing = e" />
                </td>
              </tr>
            </tbody>
          </v-table>
        </div>
      </v-card>

      <v-card v-if="scope.admin && settings" class="mt-6" data-testid="timesheet-settings">
        <div class="card-head"><h2>{{ t('timesheet.settings.title') }}</h2></div>
        <div class="card-body">
          <v-alert v-if="settingsError" type="error" variant="tonal" density="compact" class="mb-3">{{ settingsError }}</v-alert>
          <v-alert v-if="settingsNotice" type="success" variant="tonal" density="compact" class="mb-3">{{ settingsNotice }}</v-alert>
          <v-switch v-model="settings.reminderDefault" color="primary" inset :label="t('timesheet.settings.reminderDefault')" :hint="t('timesheet.settings.reminderDefaultHint')" persistent-hint class="mb-4" data-testid="timesheet-settings-reminder" />
          <v-text-field
            v-model.number="settings.editWindowDays"
            type="number"
            min="1"
            max="365"
            :label="t('timesheet.settings.editWindow')"
            :hint="t('timesheet.settings.editWindowHint')"
            persistent-hint
            :error-messages="windowValid ? '' : t('timesheet.settings.editWindowInvalid')"
            class="ts-window"
            data-testid="timesheet-settings-window"
          />
          <v-btn color="primary" class="mt-4" :loading="settingsBusy" :disabled="!windowValid" data-testid="timesheet-settings-save" @click="saveSettings">{{ t('timesheet.save') }}</v-btn>
        </div>
      </v-card>
    </template>
    <TimesheetEntryDialog
      v-if="scope?.admin"
      :model-value="!!editing"
      :entry="editing"
      :date="editing?.date ?? bangkokToday()"
      editable-from="2000-01-01"
      :today="bangkokToday()"
      @update:model-value="v => { if (!v) editing = null }"
      @saved="corrected"
    />
  </div>
</template>

<style scoped>
.ts-filters { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; }
.ts-scroll { overflow-x: auto; }
.ts-grid :deep(th), .ts-grid :deep(td) { white-space: nowrap; }
.ts-grid .ts-what { white-space: normal; min-width: 180px; max-width: 360px; overflow-wrap: anywhere; }
.ts-grid :deep(tfoot th) { font-weight: 600; }
.ts-pivot-select { max-width: 260px; }
.ts-window { max-width: 320px; }
</style>
