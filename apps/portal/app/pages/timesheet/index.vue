<script setup lang="ts">
import { TIMESHEET_MAX_DAY_MINUTES, type MyTimesheet, type TimeEntry, type TimesheetAuditEntry, type TimesheetScope, type TimesheetSuggestion, type TimesheetSuggestions } from '@yoda/shared'
import { addDays, categoryLabel, entryWhat, exportPath, hoursText, isIsoDate, mondayOf, monthRange, parseHours, timesheetError, totalsBy, weekGrid } from '~/utils/timesheet'
import { bangkokToday } from '~/utils/status'

/**
 * บันทึกงาน (1.66.0, proposal §3): my own time. A week grid, a day list with Yoda's suggestions, and a month
 * summary; add, change and remove rows inside the edit window; copy last week; export my rows. Who else read or
 * changed my rows is listed at the bottom (D12).
 */
definePageMeta({ crumbs: [{ key: 'timesheet.title' }] })

const { t, locale } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()
const { date: fmtDate, dateShort, dateTime, month: fmtMonth } = useDateFormat()
const { downloadPath } = useUpload()

type View = 'week' | 'day' | 'month'
const view = ref<View>(['day', 'month'].includes(route.query.view as string) ? (route.query.view as View) : 'week')
const date = ref(isIsoDate(route.query.date) ? (route.query.date as string) : bangkokToday())
watch([view, date], () => { void router.replace({ query: { ...route.query, view: view.value, date: date.value } }) })

const range = computed(() => {
  if (view.value === 'day') return { from: date.value, to: date.value }
  if (view.value === 'month') return monthRange(date.value)
  const from = mondayOf(date.value)
  return { from, to: addDays(from, 6) }
})

const sheet = ref<MyTimesheet | null>(null)
const loadError = ref<unknown>(null)
const error = ref('')
const notice = ref('')
const suggestions = ref<TimesheetSuggestion[]>([])
const audit = ref<TimesheetAuditEntry[]>([])
const scope = ref<TimesheetScope | null>(null)

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const s = await api<MyTimesheet>('/timesheet/entries', { query: range.value })
    if (mine !== seq) return
    sheet.value = s
    loadError.value = null
  } catch (e) {
    if (mine === seq) loadError.value = e
  }
  if (view.value === 'day') void loadSuggestions()
}
async function loadSuggestions() {
  const d = date.value
  const s = await api<TimesheetSuggestions>('/timesheet/suggestions', { query: { date: d } }).catch(() => null)
  if (s && d === date.value) suggestions.value = s.suggestions
}
watch(range, load)
onMounted(() => {
  void load()
  api<TimesheetAuditEntry[]>('/timesheet/audit').then((a) => { audit.value = a }).catch(() => { audit.value = [] })
  api<TimesheetScope>('/timesheet/scope').then((s) => { scope.value = s }).catch(() => { scope.value = null })
})

const entries = computed(() => sheet.value?.entries ?? [])
const today = computed(() => sheet.value?.today ?? bangkokToday())
const editableFrom = computed(() => sheet.value?.editableFrom ?? today.value)
const none = computed(() => t('timesheet.notLinked'))
const grid = computed(() => weekGrid(entries.value, range.value.from, none.value))
const total = computed(() => entries.value.reduce((n, e) => n + e.minutes, 0))
const dayEntries = computed(() => entries.value.filter(e => e.date === date.value))
const canAdd = computed(() => date.value >= editableFrom.value && date.value <= today.value)
const weekday = (d: string) => new Date(`${d}T12:00:00+07:00`).toLocaleDateString(locale.value === 'th' ? 'th-TH' : 'en-GB', { weekday: 'short', timeZone: 'Asia/Bangkok' })

function step(n: number) {
  if (view.value === 'day') date.value = addDays(date.value, n)
  else if (view.value === 'week') date.value = addDays(date.value, 7 * n)
  else {
    const [y, m] = date.value.split('-').map(Number) as [number, number]
    const d = new Date(Date.UTC(y, m - 1 + n, 1))
    date.value = d.toISOString().slice(0, 10)
  }
}
function openDay(d: string) {
  date.value = d
  view.value = 'day'
}
const periodLabel = computed(() => {
  if (view.value === 'day') return fmtDate(`${date.value}T12:00:00+07:00`)
  if (view.value === 'month') return fmtMonth(date.value.slice(0, 7))
  return `${dateShort(`${range.value.from}T12:00:00+07:00`)} – ${fmtDate(`${range.value.to}T12:00:00+07:00`)}`
})

// Add / change.
const dialog = ref(false)
const editing = ref<TimeEntry | null>(null)
const fromSuggestion = ref<TimesheetSuggestion | null>(null)
function add() {
  editing.value = null
  fromSuggestion.value = null
  dialog.value = true
}
function edit(e: TimeEntry) {
  if (!e.editable) return
  editing.value = e
  fromSuggestion.value = null
  dialog.value = true
}
function saved() {
  notice.value = t('timesheet.saved')
  void load()
}

// Suggestions: a known length (meetings) is added at once; else the dialog asks for the hours.
const quickHours = ref<Record<string, string>>({})
const busyKey = ref<string | null>(null)
async function addSuggestion(s: TimesheetSuggestion) {
  const m = s.minutes ?? parseHours(quickHours.value[s.key] ?? '')
  if (!m) {
    editing.value = null
    fromSuggestion.value = s
    dialog.value = true
    return
  }
  busyKey.value = s.key
  error.value = ''
  try {
    await api('/timesheet/entries', {
      method: 'POST',
      body: { date: s.date, minutes: m, category: s.category, description: s.description, projectId: s.projectId, workItemId: s.workItemId, taskId: s.taskId, agendaId: s.agendaId, source: 'suggestion' },
    })
    notice.value = t('timesheet.saved')
    await load()
  } catch (e) {
    error.value = timesheetError(e, t)
  } finally {
    busyKey.value = null
  }
}
async function dismiss(s: TimesheetSuggestion) {
  busyKey.value = s.key
  try {
    await api('/timesheet/suggestions/dismiss', { method: 'POST', body: { date: s.date, key: s.key } })
    suggestions.value = suggestions.value.filter(x => x.key !== s.key)
  } catch (e) {
    error.value = timesheetError(e, t)
  } finally {
    busyKey.value = null
  }
}
const SUGGESTION_ICONS: Record<TimesheetSuggestion['kind'], string> = {
  meeting: 'mdi-calendar-text-outline',
  task: 'mdi-checkbox-marked-circle-outline',
  run: 'mdi-robot-outline',
  mr: 'mdi-source-merge',
  discussion: 'mdi-forum-outline',
  action: 'mdi-arrow-right-bold-box-outline',
}

// Remove.
const removing = ref<TimeEntry | null>(null)
const removeBusy = ref(false)
async function remove() {
  if (!removing.value) return
  removeBusy.value = true
  try {
    await api(`/timesheet/entries/${removing.value.id}`, { method: 'DELETE' })
    removing.value = null
    notice.value = t('timesheet.removed')
    await load()
  } catch (e) {
    error.value = timesheetError(e, t)
    removing.value = null
  } finally {
    removeBusy.value = false
  }
}

// Copy last week into the empty days of this one.
const copyBusy = ref(false)
async function copyWeek() {
  copyBusy.value = true
  error.value = ''
  try {
    const r = await api<{ created: number }>('/timesheet/copy-week', { method: 'POST', body: { weekStart: range.value.from } })
    notice.value = r.created ? t('timesheet.copied', { n: r.created }) : t('timesheet.copiedNone')
    await load()
  } catch (e) {
    error.value = timesheetError(e, t)
  } finally {
    copyBusy.value = false
  }
}

// Export my rows (fetched with the bearer token, saved from a blob).
const exporting = ref<string | null>(null)
async function exportFile(format: 'csv' | 'xlsx') {
  exporting.value = format
  error.value = ''
  try {
    await downloadPath(exportPath(format, 'me', range.value), `timesheet-${range.value.from}-${range.value.to}.${format}`)
  } catch {
    error.value = t('timesheet.exportFailed')
  } finally {
    exporting.value = null
  }
}

const byProject = computed(() => totalsBy(entries.value, e => e.projectName ?? none.value))
const byCategory = computed(() => totalsBy(entries.value, e => categoryLabel(e.category, locale.value)))
const monthDays = computed(() => totalsBy(entries.value, e => e.date).sort((a, b) => a[0].localeCompare(b[0])))
const overDay = computed(() => dayEntries.value.reduce((n, e) => n + e.minutes, 0) > TIMESHEET_MAX_DAY_MINUTES)
</script>

<template>
  <div data-testid="timesheet-page">
    <PageHeader :title="t('timesheet.title')">
      <template #actions>
        <v-btn v-if="scope?.canViewTeam" to="/timesheet/team" variant="outlined" prepend-icon="mdi-account-group-outline" data-testid="timesheet-team-link">{{ t('timesheet.team.title') }}</v-btn>
        <v-menu>
          <template #activator="{ props: p }">
            <v-btn v-bind="p" variant="outlined" prepend-icon="mdi-download-outline" :loading="!!exporting" data-testid="timesheet-export">{{ t('timesheet.export') }}</v-btn>
          </template>
          <v-list density="compact">
            <v-list-item prepend-icon="mdi-microsoft-excel" :title="t('timesheet.exportXlsx')" data-testid="timesheet-export-xlsx" @click="exportFile('xlsx')" />
            <v-list-item prepend-icon="mdi-file-delimited-outline" :title="t('timesheet.exportCsv')" data-testid="timesheet-export-csv" @click="exportFile('csv')" />
          </v-list>
        </v-menu>
        <v-btn color="primary" prepend-icon="mdi-plus" :disabled="view === 'day' && !canAdd" data-testid="timesheet-add" @click="add">{{ t('timesheet.add') }}</v-btn>
      </template>
      <template #meta>
        <span>{{ t('timesheet.hint') }}</span>
        <NuxtLink to="/settings/notifications#timesheet" class="text-primary">{{ t('timesheet.reminderLink') }}</NuxtLink>
      </template>
    </PageHeader>

    <div class="ts-bar mb-4">
      <v-btn-toggle v-model="view" mandatory density="compact" variant="outlined" color="primary" data-testid="timesheet-view">
        <v-btn value="day">{{ t('timesheet.view.day') }}</v-btn>
        <v-btn value="week">{{ t('timesheet.view.week') }}</v-btn>
        <v-btn value="month">{{ t('timesheet.view.month') }}</v-btn>
      </v-btn-toggle>
      <div class="ts-bar__period">
        <v-btn icon="mdi-chevron-left" variant="text" size="small" :aria-label="t('timesheet.prev')" data-testid="timesheet-prev" @click="step(-1)" />
        <span class="ts-bar__label" data-testid="timesheet-period">{{ periodLabel }}</span>
        <v-btn icon="mdi-chevron-right" variant="text" size="small" :aria-label="t('timesheet.next')" data-testid="timesheet-next" @click="step(1)" />
        <v-btn variant="text" size="small" @click="date = today">{{ t('timesheet.today') }}</v-btn>
      </div>
      <span class="ts-bar__total text-body-2" data-testid="timesheet-total">{{ t('timesheet.total', { h: hoursText(total) }) }}</span>
    </div>

    <v-alert v-if="error" type="error" variant="tonal" density="compact" closable class="mb-4" data-testid="timesheet-error" @click:close="error = ''">{{ error }}</v-alert>
    <v-alert v-if="notice" type="success" variant="tonal" density="compact" closable class="mb-4" data-testid="timesheet-notice" @click:close="notice = ''">{{ notice }}</v-alert>

    <ErrorState v-if="loadError && !sheet" :error="loadError" data-testid="load-error" @retry="load" />
    <v-card v-else-if="!sheet"><SkeletonList :rows="4" /></v-card>

    <!-- Week -->
    <template v-else-if="view === 'week'">
      <v-card data-testid="timesheet-week">
        <div class="card-head">
          <h2>{{ t('timesheet.view.week') }}</h2>
          <v-btn
            size="small"
            variant="text"
            prepend-icon="mdi-content-copy"
            :loading="copyBusy"
            :disabled="range.from > today"
            data-testid="timesheet-copy-week"
            @click="copyWeek"
          >{{ t('timesheet.copyWeek') }}</v-btn>
        </div>
        <div class="ts-scroll">
          <v-table density="compact" class="ts-grid">
            <thead>
              <tr>
                <th>{{ t('timesheet.what') }}</th>
                <th v-for="d in grid.days" :key="d" class="text-center" :class="{ 'ts-today': d === today }">
                  <button type="button" class="ts-day-btn" :data-testid="`timesheet-day-${d}`" @click="openDay(d)">
                    <span>{{ weekday(d) }}</span><span class="text-caption">{{ Number(d.slice(8)) }}</span>
                  </button>
                </th>
                <th class="text-end">{{ t('timesheet.sum') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in grid.rows" :key="r.key" data-testid="timesheet-week-row">
                <td class="ts-what">{{ r.label }}</td>
                <td v-for="(m, i) in r.minutes" :key="i" class="text-center" :class="{ 'text-disabled': !m }">{{ hoursText(m) }}</td>
                <td class="text-end font-weight-medium">{{ hoursText(r.total) }}</td>
              </tr>
              <tr v-if="!grid.rows.length">
                <td :colspan="9" class="text-center text-medium-emphasis py-6" data-testid="timesheet-week-empty">{{ t('timesheet.weekEmpty') }}</td>
              </tr>
            </tbody>
            <tfoot v-if="grid.rows.length">
              <tr>
                <th>{{ t('timesheet.sum') }}</th>
                <th v-for="(m, i) in grid.dayTotals" :key="i" class="text-center">{{ hoursText(m) }}</th>
                <th class="text-end">{{ hoursText(grid.total) }}</th>
              </tr>
            </tfoot>
          </v-table>
        </div>
        <div class="card-body pt-0 text-caption text-medium-emphasis">{{ t('timesheet.weekHint') }}</div>
      </v-card>
    </template>

    <!-- Day -->
    <template v-else-if="view === 'day'">
      <v-card v-if="suggestions.length && canAdd" class="mb-4" data-testid="timesheet-suggestions">
        <div class="card-head">
          <h2>{{ t('timesheet.suggestions.title') }}</h2>
          <span class="text-caption text-medium-emphasis">{{ t('timesheet.suggestions.hint') }}</span>
        </div>
        <ul class="ts-list">
          <li v-for="s in suggestions" :key="s.key" data-testid="timesheet-suggestion">
            <v-icon :icon="SUGGESTION_ICONS[s.kind]" size="20" color="primary" aria-hidden="true" />
            <div class="ts-list__main">
              <div class="ts-list__title">{{ s.description }}</div>
              <div class="text-caption text-medium-emphasis">
                {{ s.projectName ?? none }} · {{ categoryLabel(s.category, locale) }}
                <template v-if="s.runnerMinutes"> · {{ t('timesheet.suggestions.runner', { m: s.runnerMinutes }) }}</template>
              </div>
            </div>
            <v-text-field
              v-if="s.minutes === null"
              v-model="quickHours[s.key]"
              density="compact"
              hide-details
              :placeholder="t('timesheet.suggestions.hours')"
              :aria-label="t('timesheet.dialog.hours')"
              class="ts-quick"
              inputmode="decimal"
              @keyup.enter="addSuggestion(s)"
            />
            <span v-else class="text-body-2 text-no-wrap">{{ t('timesheet.hoursShort', { h: hoursText(s.minutes) }) }}</span>
            <v-btn size="small" variant="tonal" color="primary" :loading="busyKey === s.key" data-testid="timesheet-suggestion-add" @click="addSuggestion(s)">{{ t('timesheet.suggestions.add') }}</v-btn>
            <v-btn size="small" variant="text" :disabled="busyKey === s.key" data-testid="timesheet-suggestion-dismiss" @click="dismiss(s)">{{ t('timesheet.suggestions.dismiss') }}</v-btn>
          </li>
        </ul>
      </v-card>

      <v-alert v-if="overDay" type="warning" variant="tonal" density="compact" class="mb-4">{{ t('timesheet.reason.day_over_limit') }}</v-alert>
      <v-alert v-if="!canAdd && date < editableFrom" type="info" variant="tonal" density="compact" class="mb-4" data-testid="timesheet-locked">
        {{ t('timesheet.locked', { date: fmtDate(`${editableFrom}T12:00:00+07:00`) }) }}
      </v-alert>

      <v-card data-testid="timesheet-day">
        <EmptyState v-if="!dayEntries.length" data-testid="timesheet-day-empty" icon="mdi-clock-outline" :title="t('timesheet.dayEmpty')" :text="canAdd ? t('timesheet.dayEmptyText') : undefined">
          <v-btn v-if="canAdd" color="primary" prepend-icon="mdi-plus" @click="add">{{ t('timesheet.add') }}</v-btn>
        </EmptyState>
        <ul v-else class="ts-list">
          <li v-for="e in dayEntries" :key="e.id" data-testid="timesheet-entry">
            <span class="ts-hours">{{ hoursText(e.minutes) }}</span>
            <div class="ts-list__main">
              <div class="ts-list__title">{{ e.description }}</div>
              <div class="text-caption text-medium-emphasis">
                {{ entryWhat(e, none) }} · {{ categoryLabel(e.category, locale) }}
                <template v-if="e.source === 'chat'"> · <v-icon icon="mdi-message-text-outline" size="12" aria-hidden="true" /> {{ t('timesheet.fromChat') }}</template>
              </div>
              <div v-if="e.privateNote" class="text-caption ts-private"><v-icon icon="mdi-lock-outline" size="12" aria-hidden="true" /> {{ e.privateNote }}</div>
            </div>
            <template v-if="e.editable">
              <v-btn icon="mdi-pencil-outline" size="small" variant="text" :aria-label="t('timesheet.edit')" data-testid="timesheet-entry-edit" @click="edit(e)" />
              <v-btn icon="mdi-delete-outline" size="small" variant="text" :aria-label="t('timesheet.remove')" data-testid="timesheet-entry-remove" @click="removing = e" />
            </template>
          </li>
        </ul>
      </v-card>
    </template>

    <!-- Month -->
    <template v-else>
      <div class="ts-month">
        <v-card data-testid="timesheet-month-projects">
          <div class="card-head"><h2>{{ t('timesheet.month.byProject') }}</h2></div>
          <ul class="ts-list ts-list--dense">
            <li v-for="[name, m] in byProject" :key="name"><div class="ts-list__main">{{ name }}</div><span class="font-weight-medium">{{ hoursText(m) }}</span></li>
            <li v-if="!byProject.length" class="text-medium-emphasis">{{ t('timesheet.monthEmpty') }}</li>
          </ul>
        </v-card>
        <v-card data-testid="timesheet-month-categories">
          <div class="card-head"><h2>{{ t('timesheet.month.byCategory') }}</h2></div>
          <ul class="ts-list ts-list--dense">
            <li v-for="[name, m] in byCategory" :key="name"><div class="ts-list__main">{{ name }}</div><span class="font-weight-medium">{{ hoursText(m) }}</span></li>
            <li v-if="!byCategory.length" class="text-medium-emphasis">{{ t('timesheet.monthEmpty') }}</li>
          </ul>
        </v-card>
        <v-card data-testid="timesheet-month-days">
          <div class="card-head"><h2>{{ t('timesheet.month.byDay') }}</h2></div>
          <ul class="ts-list ts-list--dense">
            <li v-for="[d, m] in monthDays" :key="d">
              <div class="ts-list__main"><a href="#" class="row-link" @click.prevent="openDay(d)">{{ weekday(d) }} {{ dateShort(`${d}T12:00:00+07:00`) }}</a></div>
              <span class="font-weight-medium">{{ hoursText(m) }}</span>
            </li>
            <li v-if="!monthDays.length" class="text-medium-emphasis">{{ t('timesheet.monthEmpty') }}</li>
          </ul>
        </v-card>
      </div>
    </template>

    <!-- Who sees my rows (§7) and who else read or changed them (D12). -->
    <v-card class="mt-6" data-testid="timesheet-privacy">
      <div class="card-head"><h2>{{ t('timesheet.privacy.title') }}</h2></div>
      <div class="card-body">
        <p class="text-body-2 mb-2">{{ t('timesheet.privacy.text') }}</p>
        <p v-if="!audit.length" class="text-body-2 text-medium-emphasis mb-0" data-testid="timesheet-audit-empty">{{ t('timesheet.privacy.none') }}</p>
        <ul v-else class="ts-audit" data-testid="timesheet-audit">
          <li v-for="a in audit" :key="a.id" class="text-body-2">
            {{ t(`timesheet.privacy.action.${a.action}`, { name: a.actorName }) }}
            <span class="text-medium-emphasis">· {{ dateTime(a.at) }}</span>
          </li>
        </ul>
      </div>
    </v-card>

    <TimesheetEntryDialog
      v-model="dialog"
      :entry="editing"
      :suggestion="fromSuggestion"
      :date="view === 'day' ? date : (today >= range.from && today <= range.to ? today : range.from > today ? today : range.to)"
      :editable-from="editableFrom"
      :today="today"
      @saved="saved"
    />
    <ConfirmDialog
      :model-value="!!removing"
      :title="t('timesheet.removeTitle')"
      :text="removing ? `${removing.description} · ${t('timesheet.hoursShort', { h: hoursText(removing.minutes) })}` : ''"
      :confirm-label="t('timesheet.remove')"
      destructive
      :busy="removeBusy"
      data-testid="timesheet-remove-dialog"
      @update:model-value="v => { if (!v) removing = null }"
      @confirm="remove"
    />
  </div>
</template>

<style scoped>
.ts-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.ts-bar__period { display: flex; align-items: center; gap: 4px; }
.ts-bar__label { font-weight: 600; min-width: 140px; text-align: center; }
.ts-bar__total { margin-left: auto; }
.ts-scroll { overflow-x: auto; }
.ts-grid :deep(th), .ts-grid :deep(td) { white-space: nowrap; }
.ts-grid .ts-what { white-space: normal; min-width: 200px; max-width: 360px; overflow-wrap: anywhere; }
.ts-grid :deep(tfoot th) { font-weight: 600; }
.ts-today { background: rgba(var(--v-theme-primary), .06); }
.ts-day-btn { display: inline-flex; flex-direction: column; align-items: center; background: none; border: 0; cursor: pointer; color: inherit; font: inherit; padding: 2px 6px; border-radius: 4px; }
.ts-day-btn:hover, .ts-day-btn:focus-visible { background: rgba(var(--v-theme-primary), .08); }
.ts-list { list-style: none; margin: 0; padding: 0; }
.ts-list > li { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); flex-wrap: wrap; }
.ts-list > li:first-child { border-top: 0; }
.ts-list--dense > li { padding: 6px 16px; }
.ts-list__main { flex: 1 1 200px; min-width: 0; }
.ts-list__title { overflow-wrap: anywhere; }
.ts-hours { flex: none; width: 48px; text-align: end; font-weight: 600; font-variant-numeric: tabular-nums; }
.ts-private { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); white-space: pre-wrap; }
.ts-quick { flex: 0 0 96px; }
.ts-month { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 16px; align-items: start; }
.ts-audit { margin: 0; padding-left: 20px; display: grid; gap: 4px; }
</style>
