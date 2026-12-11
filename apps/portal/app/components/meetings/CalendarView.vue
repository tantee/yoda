<script setup lang="ts">
import type { Agenda, CalendarEvent } from '@yoda/shared'
import { isIsoDate } from '~/utils/timesheet'
import { bangkokParts, byDay, EVENT_ICON, monthGrid, rangeFor, RESPONSE_COLOR, shiftAnchor, spreadDays, timeRange, weekOf, type CalendarView } from '~/utils/meetings'
import { bangkokToday } from '~/utils/status'
import { CALENDAR_GROUPS, filterEvents, GROUP_OF, loadGroups, saveGroups, type CalendarGroup } from '~/utils/personal'

/**
 * ปฏิทิน (1.68.0, §4.2): meetings, work item due dates, release train departures and cutoffs, release dates and
 * topic actions due, in a week, month or list view (our own grid: Bangkok days, Buddhist-era dates in Thai). The
 * personal calendar (`scope="me"`) or a project's (`scope="project"`). Days are clickable to book a meeting then.
 * 1.69.0: public holidays shade their day; away days show as a band (one's own with its kind, others' as "ไม่อยู่");
 * ไม่อยู่ keeps one's own away days; หาเวลาว่าง finds a time and books it.
 * 1.71.0: my own personal entries (นัดหมายส่วนตัว) show beside meetings in their own colour; a legend names each colour
 * and filters what shows (remembered in this browser). A personal entry opens its dialog; a day offers either.
 */
const props = defineProps<{ scope: 'me' | 'project'; projectId?: string }>()
const { t, locale } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()

const VIEWS: CalendarView[] = ['week', 'month', 'list']
const view = ref<CalendarView>(VIEWS.includes(route.query.view as CalendarView) ? (route.query.view as CalendarView) : 'week')
const anchor = ref<string>(isIsoDate(route.query.date) ? (route.query.date as string) : bangkokToday())
const events = ref<CalendarEvent[]>([])
const loaded = ref(false)
const loadError = ref('')
const loadFailure = ref<unknown>(null)
const dialogOpen = ref(false)
const dialogDay = ref<string | null>(null)
const dialogStart = ref<string | null>(null)
const dialogEnd = ref<string | null>(null)
const dialogPeople = ref<string[]>([])
const awayOpen = ref(false)
const freeOpen = ref(false)
const personalOpen = ref(false)
const personalId = ref<string | null>(null)
const personalOccurrence = ref<{ date: string; start: string; end: string } | null>(null)
const dayMenu = ref(false)
const dayMenuTarget = ref<Element | undefined>()
const dayMenuDay = ref<string | null>(null)
const storage = import.meta.client ? window.localStorage : null
const shown = ref<Set<CalendarGroup>>(loadGroups(storage))
const NuxtLink = resolveComponent('NuxtLink')
const { me } = useMe()
const today = bangkokToday()

const range = computed(() => rangeFor(view.value, anchor.value))
/** The legend: my personal entries and away days only on my own calendar. */
const groups = computed(() => CALENDAR_GROUPS.filter(g => props.scope === 'me' || g !== 'personal'))
const shownList = computed({
  get: () => groups.value.filter(g => shown.value.has(g)),
  set: (list: CalendarGroup[]) => {
    shown.value = new Set([...list, ...[...shown.value].filter(g => !groups.value.includes(g))])
    saveGroups(storage, shown.value)
  },
})
const visible = computed(() => filterEvents(events.value, shown.value))
const days = computed(() => byDay(spreadDays(visible.value, range.value.from, range.value.to)))
const holidays = computed(() => new Map(events.value.filter(e => e.kind === 'holiday').map(e => [e.start.slice(0, 10), title(e)])))
const weekDays = computed(() => weekOf(anchor.value))
const grid = computed(() => monthGrid(anchor.value))
const listDays = computed(() => [...days.value.keys()].filter(d => d >= range.value.from && d <= range.value.to).sort())
const dateLocale = computed(() => (locale.value === 'th' ? 'th-TH' : 'en-GB'))

const fmt = (date: string, opts: Intl.DateTimeFormatOptions) => new Date(`${date}T12:00:00Z`).toLocaleDateString(dateLocale.value, { timeZone: 'UTC', ...opts })
const heading = computed(() => {
  if (view.value === 'month') return fmt(anchor.value, { month: 'long', year: 'numeric' })
  const { from, to } = view.value === 'week' ? { from: weekDays.value[0]!, to: weekDays.value[6]! } : range.value
  return `${fmt(from, { day: 'numeric', month: 'short' })} – ${fmt(to, { day: 'numeric', month: 'short', year: 'numeric' })}`
})

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const query = { ...range.value, scope: props.scope, ...(props.projectId ? { projectId: props.projectId } : {}) }
    const list = await api<CalendarEvent[]>('/calendar', { query })
    if (mine !== seq) return
    events.value = list
    loaded.value = true
    loadError.value = ''
  } catch (e) {
    if (mine !== seq) return
    loadError.value = t(errorKey(e))
    loadFailure.value = e
  }
}
watch([range, () => props.projectId], load, { immediate: true })
watch([view, anchor], () => {
  if (props.scope === 'me') router.replace({ query: { ...route.query, view: view.value, date: anchor.value } })
})
useLiveEvents(() => {}, load)

const step = (dir: -1 | 1) => { anchor.value = shiftAnchor(view.value, anchor.value, dir) }
const goToday = () => { anchor.value = today }
function book(day: string | null) {
  dialogDay.value = day && day >= today ? day : today
  dialogStart.value = null
  dialogEnd.value = null
  dialogPeople.value = []
  dialogOpen.value = true
}
function bookSlot(slot: { start: string; end: string; peopleIds: string[] }) {
  const s = bangkokParts(slot.start)
  dialogDay.value = s.date
  dialogStart.value = s.time
  dialogEnd.value = bangkokParts(slot.end).time
  dialogPeople.value = slot.peopleIds
  dialogOpen.value = true
}
/** A day's head: on my own calendar, a meeting or a personal entry; on a project's, a meeting. */
function pickDay(day: string, ev: MouseEvent) {
  if (props.scope !== 'me') return book(day)
  dayMenuDay.value = day
  dayMenuTarget.value = ev.currentTarget as Element
  dayMenu.value = true
}
function addPersonal(day: string | null) {
  dayMenu.value = false
  personalId.value = null
  personalOccurrence.value = null
  dialogDay.value = day && day >= today ? day : (day ?? today)
  dialogStart.value = null
  dialogEnd.value = null
  personalOpen.value = true
}
function openPersonal(e: CalendarEvent) {
  if (!e.personal) return
  personalId.value = e.personal.entryId
  personalOccurrence.value = { date: e.personal.occurrence ?? bangkokParts(e.start).date, start: e.start, end: e.end ?? e.start }
  personalOpen.value = true
}
/** A personal entry is a button (its dialog); everything else links where it lives. */
const evAttrs = (e: CalendarEvent) => (e.personal ? { type: 'button', onClick: () => openPersonal(e) } : { to: e.link ?? undefined })
const evIs = (e: CalendarEvent) => (e.personal ? 'button' : NuxtLink)
const GROUP_LABEL: Record<CalendarGroup, string> = { meetings: 'calendar.group.meetings', personal: 'calendar.group.personal', work: 'calendar.group.work', releases: 'calendar.group.releases', away: 'calendar.group.away' }
async function onSaved(a: Agenda) {
  await router.push(`/agendas/${a.id}`)
}

const label = (e: CalendarEvent) => t(`calendar.kind.${e.kind}`)
/** A holiday in the reader's language; an away band: one's own with its kind, someone else's as "<name> ไม่อยู่". */
function title(e: CalendarEvent): string {
  if (e.kind === 'holiday') return locale.value === 'en' && e.titleEn ? e.titleEn : e.title
  if (e.kind === 'away' && e.away) {
    const part = e.away.part !== 'full' ? ` (${t(`calendar.awayPart.${e.away.part}`)})` : ''
    if (e.away.personId === me.value?.id) return `${e.away.kind ? t(`calendar.awayKind.${e.away.kind}`) : t('calendar.away')}${part}`
    return `${e.title} ${t('calendar.away')}${e.away.kind ? ` · ${t(`calendar.awayKind.${e.away.kind}`)}` : ''}${part}`
  }
  // A cycle phase opening or closing (บุคลากรและสมรรถนะ), named in the reader's language.
  if (e.kind === 'hr_deadline' && e.hr) return t(`calendar.hr.${e.hr.edge}`, { phase: t(`staff.cycle.phase.${e.hr.phase}`), cycle: e.hr.cycleLabel })
  return e.title
}
const weekday = (d: string) => fmt(d, { weekday: 'short' })
const dayNum = (d: string) => fmt(d, { day: 'numeric' })
const inMonth = (d: string) => d.slice(0, 7) === anchor.value.slice(0, 7)
const MONTH_SHOWN = 3
</script>

<template>
  <div class="cal" data-testid="calendar">
    <div class="cal-bar">
      <div class="cal-nav">
        <v-btn icon="mdi-chevron-left" variant="text" size="small" :aria-label="t('calendar.prev')" data-testid="cal-prev" @click="step(-1)" />
        <v-btn variant="outlined" size="small" data-testid="cal-today" @click="goToday">{{ t('calendar.today') }}</v-btn>
        <v-btn icon="mdi-chevron-right" variant="text" size="small" :aria-label="t('calendar.next')" data-testid="cal-next" @click="step(1)" />
        <h2 class="cal-heading" data-testid="cal-heading">{{ heading }}</h2>
      </div>
      <div class="cal-tools">
        <v-btn-toggle v-model="view" mandatory density="compact" variant="outlined" color="primary" data-testid="cal-view">
          <v-btn v-for="v in VIEWS" :key="v" :value="v" size="small">{{ t(`calendar.view.${v}`) }}</v-btn>
        </v-btn-toggle>
        <v-btn v-if="scope === 'me'" variant="outlined" prepend-icon="mdi-account-off-outline" data-testid="cal-away" @click="awayOpen = true">{{ t('calendar.away') }}</v-btn>
        <v-btn variant="outlined" prepend-icon="mdi-calendar-search" data-testid="cal-free-time" @click="freeOpen = true">{{ t('meetings.freeTime.find') }}</v-btn>
        <v-btn v-if="scope === 'me'" variant="outlined" color="secondary" prepend-icon="mdi-calendar-account-outline" data-testid="cal-personal" @click="addPersonal(null)">{{ t('personal.add') }}</v-btn>
        <v-btn color="primary" prepend-icon="mdi-calendar-plus" data-testid="cal-book" @click="book(null)">{{ t('meetings.new') }}</v-btn>
      </div>
    </div>

    <div class="cal-legend" role="group" :aria-label="t('calendar.legend')" data-testid="cal-legend">
      <v-chip-group v-model="shownList" multiple column>
        <v-chip v-for="g in groups" :key="g" :value="g" size="small" variant="outlined" filter :class="`cal-legend__chip cal-legend__chip--${g}`" :data-testid="`cal-legend-${g}`">
          <span class="cal-legend__dot" aria-hidden="true" />{{ t(GROUP_LABEL[g]) }}
        </v-chip>
      </v-chip-group>
    </div>

    <ErrorState v-if="loadError && !loaded" :error="loadFailure" data-testid="cal-error" @retry="load" />
    <v-card v-else-if="!loaded"><SkeletonList :rows="4" quiet /></v-card>

    <!-- Week: seven day columns (a list per day on a phone). -->
    <v-card v-else-if="view === 'week'" class="cal-week" data-testid="cal-week">
      <section v-for="d in weekDays" :key="d" class="cal-day" :class="{ 'cal-day--today': d === today, 'cal-day--holiday': holidays.has(d) }" data-testid="cal-day">
        <button type="button" class="cal-day__head" :aria-label="t('calendar.bookOn', { day: fmt(d, { weekday: 'long', day: 'numeric', month: 'long' }) })" @click="pickDay(d, $event)">
          <span class="text-caption">{{ weekday(d) }}</span>
          <span class="cal-day__num">{{ dayNum(d) }}</span>
        </button>
        <div v-if="holidays.has(d)" class="cal-holiday text-caption" data-testid="cal-holiday">{{ holidays.get(d) }}</div>
        <ul class="cal-events">
          <li v-for="e in (days.get(d) ?? []).filter(x => x.kind !== 'holiday')" :key="e.key">
            <component :is="evIs(e)" v-bind="evAttrs(e)" class="cal-ev" :class="[`cal-ev--${e.kind}`, { 'cal-ev--cancelled': e.state === 'cancelled', 'cal-ev--declined': e.response === 'declined' }]" :title="`${label(e)}: ${title(e)}`" data-testid="cal-event">
              <v-icon :icon="EVENT_ICON[e.kind]" size="14" aria-hidden="true" />
              <span class="cal-ev__body">
                <span v-if="!e.allDay" class="cal-ev__time tabular-nums">{{ timeRange(e) }}</span>
                <span class="cal-ev__title">{{ title(e) }}</span>
                <span v-if="e.kind !== 'meeting' && e.kind !== 'away' && e.kind !== 'personal'" class="cal-ev__kind">{{ label(e) }}</span>
              </span>
              <v-icon v-if="e.personal && e.personal.repeating" icon="mdi-repeat" size="12" :aria-label="t('personal.repeating')" />
              <v-icon v-if="e.response" :icon="e.response === 'accepted' ? 'mdi-check' : e.response === 'declined' ? 'mdi-close' : 'mdi-help'" :color="RESPONSE_COLOR[e.response]" size="14" :aria-label="t(`meetings.response.${e.response}`)" />
            </component>
          </li>
        </ul>
      </section>
    </v-card>

    <!-- Month: a 6 × 7 grid, a few entries per day. -->
    <v-card v-else-if="view === 'month'" class="cal-month" data-testid="cal-month">
      <div v-for="d in weekDays" :key="`h-${d}`" class="cal-month__wd text-caption" aria-hidden="true">{{ weekday(d) }}</div>
      <div v-for="d in grid" :key="d" class="cal-cell" :class="{ 'cal-cell--out': !inMonth(d), 'cal-cell--today': d === today, 'cal-cell--holiday': holidays.has(d) }" :title="holidays.get(d)">
        <button type="button" class="cal-cell__num" :aria-label="t('calendar.bookOn', { day: fmt(d, { weekday: 'long', day: 'numeric', month: 'long' }) })" @click="pickDay(d, $event)">{{ dayNum(d) }}</button>
        <component :is="evIs(e)" v-for="e in (days.get(d) ?? []).slice(0, MONTH_SHOWN)" :key="e.key" v-bind="evAttrs(e)" class="cal-chip" :class="[`cal-ev--${e.kind}`, { 'cal-ev--cancelled': e.state === 'cancelled' }]" :title="`${label(e)}: ${title(e)}`" data-testid="cal-event">
          <span v-if="!e.allDay" class="tabular-nums">{{ timeRange(e).slice(0, 5) }}</span> {{ title(e) }}
        </component>
        <button v-if="(days.get(d)?.length ?? 0) > MONTH_SHOWN" type="button" class="cal-more text-caption" @click="view = 'list'; anchor = d">{{ t('calendar.more', { n: days.get(d)!.length - MONTH_SHOWN }) }}</button>
      </div>
    </v-card>

    <!-- List: the next four weeks, day by day. -->
    <template v-else>
      <EmptyState v-if="!listDays.length" icon="mdi-calendar-blank-outline" :title="t('calendar.empty')" :text="t('calendar.emptyText')" data-testid="cal-empty" />
      <v-card v-else data-testid="cal-list">
        <section v-for="d in listDays" :key="d" class="cal-list-day">
          <h3 class="cal-list-day__head" :class="{ 'text-primary': d === today }">{{ fmt(d, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) }}</h3>
          <ul class="cal-list">
            <li v-for="e in days.get(d)" :key="e.key" class="cal-list__row" data-testid="cal-event">
              <span class="cal-list__time tabular-nums text-medium-emphasis">{{ e.allDay ? t('calendar.allDay') : timeRange(e) }}</span>
              <v-icon :icon="EVENT_ICON[e.kind]" size="18" aria-hidden="true" />
              <div class="cal-list__main">
                <button v-if="e.personal" type="button" class="row-link cal-list__btn" @click="openPersonal(e)">{{ title(e) }}</button>
                <NuxtLink v-else-if="e.link" :to="e.link" class="row-link" :class="{ 'cal-ev--cancelled': e.state === 'cancelled' }">{{ title(e) }}</NuxtLink>
                <span v-else>{{ title(e) }}</span>
                <div class="text-caption text-medium-emphasis">{{ label(e) }}<template v-if="e.projectName"> · {{ e.projectName }}</template><template v-if="e.personal?.location"> · {{ e.personal.location }}</template><template v-if="e.state === 'cancelled'"> · {{ t('meetings.state.cancelled') }}</template></div>
              </div>
              <v-chip v-if="e.response" size="x-small" variant="tonal" :color="RESPONSE_COLOR[e.response]">{{ t(`meetings.response.${e.response}`) }}</v-chip>
            </li>
          </ul>
        </section>
      </v-card>
    </template>

    <MeetingsMeetingDialog v-model="dialogOpen" :day="dialogDay" :start="dialogStart" :end="dialogEnd" :people-ids="dialogPeople" :project-id="projectId ?? null" @saved="onSaved" />
    <MeetingsPersonalEntryDialog v-if="scope === 'me'" v-model="personalOpen" :entry-id="personalId" :occurrence="personalOccurrence" :day="dialogDay" :start="dialogStart" :end="dialogEnd" @saved="load" @deleted="load" />
    <v-menu v-if="scope === 'me'" v-model="dayMenu" :target="dayMenuTarget" location="bottom start" data-testid="cal-day-menu">
      <v-list density="compact">
        <v-list-item prepend-icon="mdi-calendar-plus" :title="t('meetings.new')" data-testid="cal-day-meeting" @click="dayMenu = false; book(dayMenuDay)" />
        <v-list-item prepend-icon="mdi-calendar-account-outline" :title="t('personal.add')" data-testid="cal-day-personal" @click="addPersonal(dayMenuDay)" />
      </v-list>
    </v-menu>
    <MeetingsAwayDialog v-if="scope === 'me'" v-model="awayOpen" @changed="load" />
    <MeetingsFreeTimeDialog v-model="freeOpen" :from="anchor" @pick="bookSlot" />
  </div>
</template>

<style scoped>
.cal-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; margin-bottom: 12px; }
.cal-nav, .cal-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.cal-heading { font-size: 1.05rem; font-weight: 600; margin: 0 0 0 8px; }
.cal-week { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); }
.cal-day { min-height: 220px; border-left: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); padding: 6px; min-width: 0; }
.cal-day:first-child { border-left: 0; }
.cal-day--today { background: rgba(var(--v-theme-primary), .05); }
.cal-day__head { display: flex; align-items: baseline; gap: 6px; width: 100%; background: none; border: 0; padding: 2px 4px 6px; cursor: pointer; color: inherit; text-align: left; border-radius: 6px; }
.cal-day__head:hover, .cal-day__head:focus-visible { background: rgba(var(--v-theme-on-surface), .05); }
.cal-day__num { font-weight: 600; font-size: 1.1rem; }
.cal-day--today .cal-day__num { color: rgb(var(--v-theme-primary)); }
.cal-events { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
.cal-ev { display: flex; align-items: flex-start; gap: 4px; padding: 4px 6px; border-radius: 6px; text-decoration: none; color: inherit; font-size: .8rem; line-height: 1.3; border-left: 3px solid rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), .08); }
.cal-ev:hover { background: rgba(var(--v-theme-primary), .14); }
.cal-ev__body { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; overflow-wrap: anywhere; }
.cal-ev__time { font-weight: 600; }
.cal-ev__kind { font-size: .7rem; opacity: .75; }
.cal-ev--due, .cal-ev--action { border-left-color: rgb(var(--v-theme-warning)); background: rgba(var(--v-theme-warning), .1); }
.cal-ev--train_departure, .cal-ev--train_cutoff, .cal-ev--release { border-left-color: rgb(var(--v-theme-success)); background: rgba(var(--v-theme-success), .1); }
.cal-ev--away { border-left-color: rgba(var(--v-theme-on-surface), .35); background: rgba(var(--v-theme-on-surface), .06); font-style: italic; }
.cal-ev--personal { border-left-color: rgb(var(--v-theme-secondary)); background: rgba(var(--v-theme-secondary), .1); }
.cal-ev--personal:hover { background: rgba(var(--v-theme-secondary), .16); }
button.cal-ev, button.cal-chip { width: 100%; text-align: left; border-top: 0; border-right: 0; border-bottom: 0; cursor: pointer; font-family: inherit; }
.cal-legend { margin: -4px 0 8px; }
.cal-legend__dot { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 6px; background: rgb(var(--v-theme-primary)); }
.cal-legend__chip--personal .cal-legend__dot { background: rgb(var(--v-theme-secondary)); }
.cal-legend__chip--work .cal-legend__dot { background: rgb(var(--v-theme-warning)); }
.cal-legend__chip--releases .cal-legend__dot { background: rgb(var(--v-theme-success)); }
.cal-legend__chip--away .cal-legend__dot { background: rgba(var(--v-theme-on-surface), .35); }
.cal-list__btn { background: none; border: 0; padding: 0; font-family: inherit; font-size: inherit; cursor: pointer; text-align: left; color: rgb(var(--v-theme-primary)); }
.cal-ev--holiday { border-left-color: rgb(var(--v-theme-error)); background: rgba(var(--v-theme-error), .08); }
.cal-day--holiday, .cal-cell--holiday { background: rgba(var(--v-theme-error), .05); }
.cal-holiday { color: rgb(var(--v-theme-error)); padding: 0 4px 4px; overflow-wrap: anywhere; }
.cal-ev--cancelled { text-decoration: line-through; opacity: .6; }
.cal-ev--declined { opacity: .6; }
.cal-month { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); }
.cal-month__wd { padding: 6px 8px; font-weight: 600; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.cal-cell { min-height: 96px; padding: 4px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-left: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.cal-cell:nth-child(7n + 1) { border-left: 0; }
.cal-cell--out { background: rgba(var(--v-theme-on-surface), .03); color: rgba(var(--v-theme-on-surface), .55); }
.cal-cell--today .cal-cell__num { background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); }
.cal-cell__num { align-self: flex-start; min-width: 26px; height: 26px; border-radius: 13px; border: 0; background: none; color: inherit; font-weight: 600; cursor: pointer; }
.cal-cell__num:hover, .cal-cell__num:focus-visible { background: rgba(var(--v-theme-on-surface), .08); }
.cal-chip { display: block; font-size: .72rem; line-height: 1.3; padding: 1px 4px; border-radius: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-decoration: none; color: inherit; border-left: 3px solid rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), .08); }
.cal-chip.cal-ev--personal { border-left-color: rgb(var(--v-theme-secondary)); background: rgba(var(--v-theme-secondary), .12); }
.cal-more { background: none; border: 0; color: rgb(var(--v-theme-primary)); cursor: pointer; text-align: left; padding: 0 4px; }
.cal-list-day + .cal-list-day { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.cal-list-day__head { font-size: .9rem; font-weight: 600; margin: 0; padding: 10px 16px 4px; }
.cal-list { list-style: none; margin: 0; padding: 0 0 8px; }
.cal-list__row { display: flex; align-items: center; gap: 10px; padding: 6px 16px; }
.cal-list__time { flex: none; width: 96px; font-size: .85rem; }
.cal-list__main { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 959px) {
  .cal-week { grid-template-columns: 1fr; }
  .cal-day { min-height: 0; border-left: 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
  .cal-day:first-child { border-top: 0; }
  .cal-day__head { flex-direction: row; }
}
@media (max-width: 599px) {
  .cal-cell { min-height: 64px; }
  .cal-chip { font-size: 0; padding: 0; height: 6px; border-left-width: 0; }
  .cal-list__time { width: 72px; }
}
</style>
