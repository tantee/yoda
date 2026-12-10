<script setup lang="ts">
import type { Agenda, Discussion, MeetingResponse, SeriesScope } from '@yoda/shared'
import { moveItem } from '~/utils/agendas'
import { briefFailKey } from '~/utils/discussions'
import { recurrenceLabel, RESPONSE_COLOR, timeRange } from '~/utils/meetings'

/**
 * การประชุม (1.58, 1.68.0): a meeting's page. รายละเอียด (time, place, link, people and their answers, my answer),
 * วาระ (topics and other points), สไลด์, บันทึกการประชุม (minutes; the runner can draft them) and ผลลัพธ์ (actions).
 * Who edits: its creator, chair, the PMs of its project (any PM for a department meeting) and admins.
 */

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const api = useApi()
const id = route.params.id as string
const TABS = ['details', 'agenda', 'slides', 'minutes', 'outcomes'] as const
type Tab = (typeof TABS)[number]
const tab = ref<Tab>(TABS.includes(route.query.tab as Tab) ? (route.query.tab as Tab) : 'details')
watch(tab, v => router.replace({ query: { ...route.query, tab: v === 'details' ? undefined : v } }))

const agenda = ref<Agenda | null>(null)
// A project meeting seen from outside its project: the details tab only (title, time, attendees).
const shownTabs = computed<readonly Tab[]>(() => (agenda.value?.limited ? ['details'] : TABS))
watch(shownTabs, (v) => { if (!v.includes(tab.value)) tab.value = 'details' })
const canEdit = computed(() => !!agenda.value?.canEdit && agenda.value.state !== 'cancelled')
const editOpen = ref(false)
const cancelOpen = ref(false)
const cancelReason = ref('')
const cancelError = ref('')
const notes = ref('')
const notesSaved = ref(false)
const answerComment = ref('')
// ประชุมประจำ (1.69.0): answer or cancel this meeting only, or with the ones after it.
const answerFollowing = ref(false)
const cancelScope = ref<SeriesScope>('this')
useBreadcrumb(() => (agenda.value ? [{ label: agenda.value.title }] : []))
const full = ref<Record<string, Discussion>>({})
const candidates = ref<Discussion[]>([])
const loadError = ref('')
const loadFailure = ref<unknown>(null)
const notFound = ref(false)
const error = ref('')
const deleteError = ref('')
const dragFrom = ref<number | null>(null)
const dragOver = ref<number | null>(null)
const busy = ref(false)
const deleteOpen = ref(false)
const addId = ref<string | null>(null)

const { dateTimeLong: fmt, date: fmtDate } = useDateFormat()
const ids = computed(() => agenda.value?.items.map(i => i.discussionId) ?? [])
/** The projects of the agenda's discussions: where a runner task about the meeting may run. */
const agendaProjects = computed(() => {
  const m = new Map<string, string>()
  for (const d of Object.values(full.value)) if (d.projectId && d.projectName) m.set(d.projectId, d.projectName)
  return [...m].map(([pid, name]) => ({ id: pid, name }))
})
const { me: viewer } = useMe()
const addItems = computed(() => candidates.value.filter(c => !ids.value.includes(c.id)).map(c => ({ value: c.id, title: c.question, subtitle: c.projectName ?? t('discussions.department') })))

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const a = await api<Agenda>(`/agendas/${id}`)
    if (mine !== seq) return
    agenda.value = a
    if (!notesDirty.value) notes.value = a.generalNotes
    loadError.value = ''
    const details = await Promise.all(a.items.map(i => api<Discussion>(`/discussions/${i.discussionId}`).catch(() => null)))
    if (mine !== seq) return
    full.value = Object.fromEntries(details.filter((x): x is Discussion => !!x).map(x => [x.id, x]))
    if (a.canEdit) candidates.value = await api<Discussion[]>('/discussions', { query: { state: 'open' } })
  } catch (e) {
    if (mine !== seq) return
    notFound.value = !agenda.value && errorKey(e) === 'errors.notFound'
    loadError.value = t(errorKey(e))
    loadFailure.value = e
  }
}
let timer: ReturnType<typeof setTimeout> | null = null
function loadSoon() {
  if (timer) clearTimeout(timer)
  timer = setTimeout(load, 200)
}
onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
})
onMounted(load)
useLiveEvents((e) => {
  if (e.type.startsWith('discussion.')) loadSoon()
}, loadSoon)

async function putItems(next: string[]) {
  busy.value = true
  error.value = ''
  try {
    agenda.value = await api<Agenda>(`/agendas/${id}/items`, { method: 'PUT', body: { discussionIds: next } })
    seq++
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
function move(i: number, to: number) {
  if (to < 0 || to >= ids.value.length || to === i) return
  return putItems(moveItem(ids.value, i, to))
}
// Drag starts only from the handle (text and links in the row stay selectable); the whole row is the drag image.
function onDragStart(i: number, e: DragEvent) {
  dragFrom.value = i
  e.dataTransfer?.setData('text/plain', String(i))
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    const row = (e.currentTarget as HTMLElement | null)?.closest('li')
    if (row) e.dataTransfer.setDragImage(row, 16, 16)
  }
}
function onDrop(i: number) {
  const from = dragFrom.value
  dragFrom.value = null
  dragOver.value = null
  if (from !== null) void move(from, i)
}
function onDragEnd() {
  dragFrom.value = null
  dragOver.value = null
}
const remove = (i: number) => putItems(ids.value.filter((_, k) => k !== i))
async function add() {
  if (!addId.value) return
  const next = [...ids.value, addId.value]
  addId.value = null
  await putItems(next)
}
const printPage = () => window.print()
const { downloadPath } = useUpload()
async function meetingPptx() {
  error.value = ''
  try {
    await downloadPath(`/agendas/${id}/deck.pptx`, `${(agenda.value?.title ?? 'meeting').slice(0, 80)}.pptx`)
  } catch (e) {
    error.value = t((e as { key?: string }).key ?? 'errors.generic')
  }
}
const notesDirty = computed(() => !!agenda.value && notes.value !== agenda.value.generalNotes)
async function patch(body: Record<string, unknown>) {
  busy.value = true
  error.value = ''
  try {
    agenda.value = await api<Agenda>(`/agendas/${id}`, { method: 'PATCH', body })
    return true
  } catch (e) {
    error.value = t(errorKey(e))
    return false
  } finally {
    busy.value = false
  }
}
async function saveNotes() {
  notesSaved.value = false
  if (await patch({ generalNotes: notes.value })) notesSaved.value = true
}
// Each topic's minutes on this meeting (1.69.0): its managers and the meeting's chair write them here.
const itemNotes = ref<Record<string, string>>({})
const itemSaved = ref<string | null>(null)
const itemNote = (it: Agenda['items'][number]) => itemNotes.value[it.agendaItemId] ?? it.notes
async function saveItemNotes(it: Agenda['items'][number]) {
  busy.value = true
  error.value = ''
  itemSaved.value = null
  try {
    await api(`/agenda-items/${it.agendaItemId}`, { method: 'PATCH', body: { notes: itemNote(it) } })
    agenda.value = await api<Agenda>(`/agendas/${id}`)
    delete itemNotes.value[it.agendaItemId]
    itemSaved.value = it.agendaItemId
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
async function answer(response: Exclude<MeetingResponse, 'pending'>) {
  busy.value = true
  error.value = ''
  try {
    agenda.value = await api<Agenda>(`/agendas/${id}/response`, { method: 'POST', body: { response, comment: answerComment.value.trim(), scope: answerFollowing.value ? 'following' : 'this' } })
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
function openCancel() {
  cancelReason.value = ''
  cancelError.value = ''
  cancelScope.value = 'this'
  cancelOpen.value = true
}
async function cancelMeeting() {
  busy.value = true
  cancelError.value = ''
  try {
    agenda.value = await api<Agenda>(`/agendas/${id}/cancel`, { method: 'POST', body: { reason: cancelReason.value.trim(), scope: cancelScope.value } })
    cancelOpen.value = false
  } catch (e) {
    cancelError.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
const repeats = computed(() => {
  const s = agenda.value?.series
  return s ? recurrenceLabel(s.recurrence, s.startDate, t, n => t(`meetings.weekday.${n}`), fmtDate) : ''
})
async function downloadIcs() {
  error.value = ''
  try {
    await downloadPath(`/agendas/${id}/meeting.ics`, `${(agenda.value?.title ?? 'meeting').slice(0, 80)}.ics`)
  } catch (e) {
    error.value = t((e as { key?: string }).key ?? 'errors.generic')
  }
}
const invited = computed(() => !!agenda.value?.myResponse)
const when = computed(() => (agenda.value ? `${fmtDate(agenda.value.meetingAt)} ${timeRange({ start: agenda.value.meetingAt, end: agenda.value.endsAt || null, allDay: false })}` : ''))
const counts = computed(() => {
  const c = { accepted: 0, tentative: 0, declined: 0, pending: 0 }
  for (const a of agenda.value?.attendees ?? []) c[a.response]++
  return c
})
const totalMinutes = computed(() => agenda.value?.items.reduce((n, i) => n + (i.minutesAllowed ?? 0), 0) ?? 0)
function openDelete() {
  deleteError.value = ''
  deleteOpen.value = true
}
async function deleteAgenda() {
  busy.value = true
  deleteError.value = ''
  try {
    await api(`/agendas/${id}`, { method: 'DELETE' })
    deleteOpen.value = false
    await router.push('/agendas')
  } catch (e) {
    deleteError.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div>
    <div class="no-print">
      <EmptyState v-if="!agenda && notFound" icon="mdi-calendar-remove-outline" wisdom="notFound" :title="t('discussions.agenda.notFound')" data-testid="load-error">
        <v-btn color="primary" variant="flat" to="/agendas">{{ t('discussions.agenda.backToList') }}</v-btn>
      </EmptyState>
      <ErrorState v-else-if="!agenda && loadError" :error="loadFailure" data-testid="load-error" @retry="load" />
      <SkeletonDetail v-else-if="!agenda" />
    </div>
    <template v-if="agenda">
      <div class="no-print">
        <PageHeader :title="agenda.title">
          <template #actions>
            <v-btn v-if="agenda.onlineUrl && agenda.state !== 'cancelled'" color="primary" prepend-icon="mdi-video-outline" :href="agenda.onlineUrl" target="_blank" rel="noopener noreferrer" data-testid="meeting-join">{{ t('meetings.join') }}</v-btn>
            <v-btn v-if="canEdit" variant="outlined" prepend-icon="mdi-pencil-outline" data-testid="meeting-edit" @click="editOpen = true">{{ t('meetings.edit') }}</v-btn>
            <v-menu location="bottom end">
              <template #activator="{ props: act }">
                <v-btn v-bind="act" icon="mdi-dots-horizontal" variant="outlined" size="small" :aria-label="t('discussions.more')" :title="t('discussions.more')" data-testid="agenda-more" />
              </template>
              <v-list density="compact">
                <v-list-item prepend-icon="mdi-calendar-export-outline" :title="t('meetings.ics')" data-testid="meeting-ics" @click="downloadIcs" />
                <v-list-item prepend-icon="mdi-printer-outline" :title="t('discussions.agenda.print')" data-testid="print-btn" @click="printPage" />
                <template v-if="canEdit">
                  <v-divider class="my-1" />
                  <v-list-item prepend-icon="mdi-calendar-remove-outline" :title="t('meetings.cancelMenu')" data-testid="meeting-cancel" @click="openCancel" />
                </template>
                <v-list-item v-if="agenda.canEdit" base-color="error" prepend-icon="mdi-delete-outline" :title="t('discussions.agenda.deleteMenu')" data-testid="agenda-delete" @click="openDelete" />
              </v-list>
            </v-menu>
          </template>
          <template #meta>
            <span data-testid="agenda-when"><v-icon icon="mdi-calendar-clock-outline" size="16" aria-hidden="true" /> {{ when }}</span>
            <span v-if="agenda.location"><v-icon icon="mdi-map-marker-outline" size="16" aria-hidden="true" /> {{ agenda.location }}</span>
            <span v-if="agenda.projectName"><v-icon icon="mdi-folder-outline" size="16" aria-hidden="true" /> {{ agenda.projectName }}</span>
            <span v-if="agenda.visibility === 'private'"><v-icon icon="mdi-lock-outline" size="16" aria-hidden="true" /> {{ t('meetings.privateShort') }}</span>
            <span v-if="repeats" data-testid="meeting-series"><v-icon icon="mdi-repeat" size="16" aria-hidden="true" /> {{ repeats }}</span>
            <v-chip v-if="agenda.state !== 'scheduled'" size="x-small" variant="tonal" :color="agenda.state === 'cancelled' ? 'error' : 'success'" data-testid="meeting-state">{{ t(`meetings.state.${agenda.state}`) }}</v-chip>
          </template>
          <template #tabs>
            <v-tabs v-model="tab" density="compact" color="primary" show-arrows data-testid="meeting-tabs">
              <v-tab v-for="k in shownTabs" :key="k" :value="k" :data-testid="`tab-${k}`">{{ t(`meetings.tabs.${k}`) }}</v-tab>
            </v-tabs>
          </template>
        </PageHeader>
        <v-alert v-if="agenda.limited" type="info" variant="tonal" density="compact" class="mb-4" data-testid="meeting-limited">{{ t('meetings.limitedNote') }}</v-alert>
        <v-alert v-if="agenda.state === 'cancelled'" type="error" variant="tonal" density="compact" class="mb-4" data-testid="meeting-cancelled">{{ t('meetings.cancelledNote') }}</v-alert>
        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4" data-testid="action-error">{{ error }}</v-alert>

        <!-- รายละเอียด -->
        <template v-if="tab === 'details'">
          <v-card v-if="invited && agenda.state !== 'cancelled'" class="mb-4" data-testid="meeting-rsvp">
            <div class="card-head"><h2>{{ t('meetings.myAnswer') }}</h2><v-chip size="small" variant="tonal" :color="RESPONSE_COLOR[agenda.myResponse!]">{{ t(`meetings.response.${agenda.myResponse}`) }}</v-chip></div>
            <div class="card-body mtg-rsvp">
              <v-text-field v-model="answerComment" :label="t('meetings.answerComment')" maxlength="500" density="compact" hide-details data-testid="rsvp-comment" />
              <div class="mtg-rsvp__btns">
                <v-btn color="success" variant="tonal" prepend-icon="mdi-check" :loading="busy" data-testid="rsvp-accepted" @click="answer('accepted')">{{ t('meetings.answer.accepted') }}</v-btn>
                <v-btn color="warning" variant="tonal" prepend-icon="mdi-help" :disabled="busy" data-testid="rsvp-tentative" @click="answer('tentative')">{{ t('meetings.answer.tentative') }}</v-btn>
                <v-btn color="error" variant="tonal" prepend-icon="mdi-close" :disabled="busy" data-testid="rsvp-declined" @click="answer('declined')">{{ t('meetings.answer.declined') }}</v-btn>
              </div>
              <v-checkbox v-if="agenda.series" v-model="answerFollowing" :label="t('meetings.scope.answerFollowing')" density="compact" hide-details data-testid="rsvp-following" />
            </div>
          </v-card>
          <v-card class="mb-4" data-testid="meeting-details">
            <div class="card-head"><h2>{{ t('meetings.tabs.details') }}</h2></div>
            <dl class="card-body mtg-dl">
              <dt>{{ t('meetings.when') }}</dt><dd>{{ when }}</dd>
              <template v-if="agenda.location"><dt>{{ t('meetings.location') }}</dt><dd>{{ agenda.location }}</dd></template>
              <template v-if="agenda.onlineUrl"><dt>{{ t('meetings.onlineUrl') }}</dt><dd><a :href="agenda.onlineUrl" target="_blank" rel="noopener noreferrer">{{ agenda.onlineUrl }}</a></dd></template>
              <dt>{{ t('meetings.chair') }}</dt><dd>{{ agenda.chairName ?? '—' }}</dd>
              <template v-if="agenda.description"><dt>{{ t('meetings.description') }}</dt><dd class="pre">{{ agenda.description }}</dd></template>
              <dt>{{ t('meetings.reminders') }}</dt><dd>{{ agenda.reminderMinutes.map(m => (m >= 60 ? t('meetings.reminderHours', { n: m / 60 }) : t('meetings.reminderMinutes', { n: m }))).join(', ') || '—' }}</dd>
            </dl>
          </v-card>
          <v-card data-testid="meeting-people">
            <div class="card-head">
              <h2>{{ t('meetings.attendees') }}<span class="count-pill ml-2">{{ agenda.attendees.length }}</span></h2>
              <span class="text-caption text-medium-emphasis">{{ t('meetings.counts', counts) }}</span>
            </div>
            <ul class="mtg-people" data-testid="agenda-attendees-list">
              <li v-for="p in agenda.attendees" :key="p.id">
                <span class="mtg-people__name">{{ p.name }}<span v-if="p.role !== 'required'" class="text-caption text-medium-emphasis"> · {{ t(`meetings.role.${p.role}`) }}</span></span>
                <span v-if="p.comment" class="text-caption text-medium-emphasis mtg-people__comment">“{{ p.comment }}”</span>
                <v-chip size="x-small" variant="tonal" :color="RESPONSE_COLOR[p.response]">{{ t(`meetings.response.${p.response}`) }}</v-chip>
              </li>
            </ul>
          </v-card>
        </template>

        <!-- วาระ -->
        <template v-if="tab === 'agenda'">
        <v-card v-if="agenda.extraPoints.length" class="mb-4" data-testid="meeting-extra">
          <div class="card-head"><h2>{{ t('meetings.extraPoints') }}</h2></div>
          <ol class="card-body mtg-extra"><li v-for="(x, i) in agenda.extraPoints" :key="i">{{ x }}</li></ol>
        </v-card>
        <v-card class="agenda-card">
          <div class="card-head">
            <h2>{{ t('discussions.agenda.itemsTitle') }}</h2>
            <span v-if="!canEdit" class="text-caption text-medium-emphasis">{{ t('discussions.agenda.readOnly') }}</span>
            <span v-else-if="agenda.items.length > 1" class="text-caption text-medium-emphasis">{{ t('discussions.agenda.dragHint') }}</span>
          </div>
          <EmptyState v-if="!agenda.items.length" icon="mdi-format-list-numbered" :title="t('discussions.agenda.noItems')" :text="canEdit ? t('discussions.agenda.noItemsText') : undefined" data-testid="agenda-empty" />
          <ol v-else class="agenda-items" data-testid="agenda-items">
            <li
              v-for="(it, i) in agenda.items"
              :key="it.discussionId"
              class="agenda-item"
              :class="{ 'agenda-item--over': dragOver === i && dragFrom !== i, 'agenda-item--dragging': dragFrom === i }"
              data-testid="agenda-item"
              @dragover.prevent="dragOver = i"
              @dragleave="dragOver = dragOver === i ? null : dragOver"
              @drop.prevent="onDrop(i)"
            >
              <span
                v-if="canEdit"
                class="agenda-item__handle"
                :draggable="!busy"
                aria-hidden="true"
                data-testid="agenda-drag-handle"
                @dragstart="onDragStart(i, $event)"
                @dragend="onDragEnd"
              ><v-icon icon="mdi-drag-vertical" /></span>
              <span class="agenda-item__n tabular-nums">{{ i + 1 }}</span>
              <div class="agenda-item__main">
                <NuxtLink :to="`/discussions/${it.discussionId}`" class="row-link">{{ it.question }}</NuxtLink>
                <div class="agenda-item__meta">
                  <span class="text-caption text-medium-emphasis">{{ it.projectName ?? t('discussions.department') }}</span>
                  <PriorityMark :priority="it.priority" />
                  <StatusChip kind="discussion" :value="it.state" size="x-small" />
                  <span v-if="it.minutesAllowed" class="text-caption text-medium-emphasis">{{ t('topicAgenda.minutesShort', { n: it.minutesAllowed }) }}</span>
                  <v-chip v-if="it.outcome" size="x-small" variant="tonal">{{ t(`topicAgenda.outcome.${it.outcome}`) }}</v-chip>
                  <NuxtLink v-if="it.agendaItemId" :to="`/agenda-items/${it.agendaItemId}/deck`" class="text-caption" data-testid="item-deck-link"><v-icon icon="mdi-presentation" size="14" aria-hidden="true" /> {{ it.deckState === 'pending' ? t('deck.preparing') : t('deck.open') }}</NuxtLink>
                </div>
              </div>
              <v-menu v-if="canEdit" location="bottom end">
                <template #activator="{ props: act }">
                  <v-btn v-bind="act" icon="mdi-dots-horizontal" variant="text" size="small" :disabled="busy" :aria-label="t('discussions.agenda.itemMenu', { n: i + 1 })" data-testid="item-menu" />
                </template>
                <v-list density="compact">
                  <v-list-item v-if="i > 0" prepend-icon="mdi-arrow-up" :title="t('discussions.agenda.moveUp')" data-testid="move-up" @click="move(i, i - 1)" />
                  <v-list-item v-if="i < agenda.items.length - 1" prepend-icon="mdi-arrow-down" :title="t('discussions.agenda.moveDown')" data-testid="move-down" @click="move(i, i + 1)" />
                  <v-divider class="my-1" />
                  <v-list-item base-color="error" prepend-icon="mdi-close" :title="t('discussions.agenda.remove')" data-testid="remove-item" @click="remove(i)" />
                </v-list>
              </v-menu>
            </li>
          </ol>
          <div v-if="canEdit" class="agenda-add">
            <v-autocomplete
              v-model="addId"
              :items="addItems"
              :label="t('discussions.agenda.add')"
              :no-data-text="t('discussions.agenda.addNone')"
              prepend-inner-icon="mdi-magnify"
              clearable
              data-testid="add-select"
            />
            <v-btn color="primary" variant="tonal" prepend-icon="mdi-plus" :disabled="!addId" :loading="busy" data-testid="add-btn" @click="add">{{ t('discussions.agenda.addAction') }}</v-btn>
          </div>
        </v-card>
        </template>

        <!-- สไลด์ -->
        <v-card v-if="tab === 'slides'" data-testid="meeting-slides-tab">
          <div class="card-head"><h2>{{ t('meetings.tabs.slides') }}</h2></div>
          <div class="card-body">
            <div class="mtg-slide-btns mb-3">
              <v-btn color="primary" prepend-icon="mdi-play" :to="`/agendas/${id}/slides`" :disabled="!agenda.items.length" data-testid="meeting-slides">{{ t('deck.meetingDeck') }}</v-btn>
              <v-btn variant="outlined" prepend-icon="mdi-presentation" :to="`/agendas/${id}/present`" :disabled="!agenda.items.length" data-testid="present-btn">{{ t('discussions.agenda.present') }}</v-btn>
              <v-btn variant="outlined" prepend-icon="mdi-microsoft-powerpoint" :disabled="!agenda.items.length" data-testid="meeting-pptx" @click="meetingPptx">PPTX</v-btn>
            </div>
            <p v-if="!agenda.items.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('meetings.noSlides') }}</p>
            <ul v-else class="mtg-decks">
              <li v-for="(it, i) in agenda.items" :key="it.agendaItemId">
                <span class="tabular-nums text-medium-emphasis">{{ i + 1 }}.</span>
                <span class="mtg-decks__q">{{ it.question }}</span>
                <NuxtLink :to="`/agenda-items/${it.agendaItemId}/deck`" class="text-body-2">{{ it.deckState === 'pending' ? t('deck.preparing') : t('deck.open') }}</NuxtLink>
              </li>
            </ul>
          </div>
        </v-card>

        <!-- บันทึกการประชุม -->
        <template v-if="tab === 'minutes'">
          <v-card class="mb-4" data-testid="meeting-minutes">
            <div class="card-head">
              <h2>{{ t('meetings.minutes') }}</h2>
              <span v-if="notesSaved && !notesDirty" class="text-caption text-medium-emphasis d-flex align-center ga-1"><v-icon icon="mdi-check" size="14" color="success" aria-hidden="true" />{{ t('notifications.settings.saved') }}</span>
            </div>
            <div class="card-body">
              <p class="text-body-2 text-medium-emphasis">{{ t('meetings.minutesHint') }}</p>
              <v-textarea v-model="notes" :label="t('meetings.minutes')" :readonly="!canEdit" rows="6" auto-grow maxlength="50000" data-testid="minutes-text" />
              <v-btn v-if="canEdit" color="primary" :disabled="!notesDirty" :loading="busy" data-testid="minutes-save" @click="saveNotes">{{ t('common.save') }}</v-btn>
            </div>
          </v-card>
          <v-card v-if="agenda.items.length" class="mb-4">
            <div class="card-head"><h2>{{ t('meetings.topicMinutes') }}</h2></div>
            <ul class="mtg-topic-minutes card-body">
              <li v-for="(it, i) in agenda.items" :key="it.agendaItemId" data-testid="topic-minutes">
                <div class="mtg-decks__row">
                  <span class="tabular-nums text-medium-emphasis">{{ i + 1 }}.</span>
                  <NuxtLink :to="`/discussions/${it.discussionId}`" class="row-link mtg-decks__q">{{ it.question }}</NuxtLink>
                  <v-chip v-if="it.outcome" size="x-small" variant="tonal">{{ t(`topicAgenda.outcome.${it.outcome}`) }}</v-chip>
                </div>
                <template v-if="it.canWriteMinutes">
                  <v-textarea
                    :model-value="itemNote(it)"
                    :label="t('topicAgenda.minutesLabel')"
                    rows="2"
                    auto-grow
                    maxlength="20000"
                    hide-details
                    class="mt-2"
                    data-testid="topic-minutes-text"
                    @update:model-value="(v: string) => (itemNotes[it.agendaItemId] = v)"
                  />
                  <div class="d-flex align-center ga-2 mt-2">
                    <v-btn size="small" color="primary" variant="tonal" :disabled="itemNote(it) === it.notes" :loading="busy" data-testid="topic-minutes-save" @click="saveItemNotes(it)">{{ t('common.save') }}</v-btn>
                    <span v-if="itemSaved === it.agendaItemId" class="text-caption text-medium-emphasis"><v-icon icon="mdi-check" size="14" color="success" aria-hidden="true" />{{ t('notifications.settings.saved') }}</span>
                  </div>
                </template>
                <div v-else-if="it.notes" class="mtg-topic-minutes__text text-body-2 mt-1">{{ it.notes }}</div>
              </li>
            </ul>
          </v-card>
          <AgentAgendaTasks v-if="viewer?.isStaff" :agenda-id="id" :projects="agendaProjects" />
        </template>

        <!-- ผลลัพธ์ -->
        <DiscussionsMeetingActions v-if="tab === 'outcomes' && viewer?.isStaff" :agenda-id="id" />
      </div>

      <!-- Printable layout: shown only when printing. -->
      <div class="print-only agenda-print" data-testid="print-layout">
        <h1>{{ agenda.title }}</h1>
        <p>{{ when }}<template v-if="agenda.location"> · {{ agenda.location }}</template></p>
        <section v-for="(it, i) in agenda.items" :key="it.discussionId" class="print-item">
          <h2>{{ i + 1 }}. {{ it.question }}</h2>
          <p class="meta">{{ it.projectName ?? t('discussions.department') }} · {{ t(`priority.${it.priority}`) }}</p>
          <template v-if="full[it.discussionId]">
            <p v-if="full[it.discussionId]!.details" class="pre">{{ full[it.discussionId]!.details }}</p>
            <p v-if="full[it.discussionId]!.brief?.status === 'failed'" class="meta">
              {{ t('discussions.brief.failed', { reason: t(briefFailKey(full[it.discussionId]!.brief!.failReason)) }) }}
            </p>
            <template v-if="full[it.discussionId]!.brief && full[it.discussionId]!.brief!.status !== 'pending'">
              <p v-if="full[it.discussionId]!.brief!.context" class="pre">{{ full[it.discussionId]!.brief!.context }}</p>
              <ul>
                <li v-for="o in full[it.discussionId]!.brief!.options" :key="o.key">
                  <strong>{{ o.title }}</strong>
                  <template v-if="o.key === full[it.discussionId]!.brief!.recommendedKey"> ({{ t('discussions.brief.recommended') }})</template>
                  · {{ t('discussions.votes', { n: full[it.discussionId]!.voteCounts[o.key] ?? 0 }) }}
                  <div v-if="o.pros" class="pre">{{ t('discussions.brief.pros') }}: {{ o.pros }}</div>
                  <div v-if="o.cons" class="pre">{{ t('discussions.brief.cons') }}: {{ o.cons }}</div>
                </li>
              </ul>
              <p v-if="full[it.discussionId]!.brief!.recommendation" class="pre">{{ t('discussions.brief.recommendation') }}: {{ full[it.discussionId]!.brief!.recommendation }}</p>
            </template>
          </template>
          <div class="notes">{{ t('discussions.agenda.notes') }}:</div>
        </section>
      </div>

      <MeetingsMeetingDialog v-model="editOpen" :agenda="agenda" @saved="a => { agenda = a; load() }" />
      <AppDialog v-model="cancelOpen" :title="t('meetings.cancelTitle', { title: agenda.title })" size="confirm" :busy="busy" data-testid="meeting-cancel-dialog">
        <p class="text-body-2">{{ t('meetings.cancelText') }}</p>
        <v-radio-group v-if="agenda.series" v-model="cancelScope" hide-details class="mb-2" data-testid="meeting-cancel-scope">
          <v-radio value="this" :label="t('meetings.scope.this')" />
          <v-radio value="following" :label="t('meetings.scope.cancelFollowing')" data-testid="meeting-cancel-following" />
        </v-radio-group>
        <v-text-field v-model="cancelReason" :label="t('meetings.cancelReason')" maxlength="500" data-testid="meeting-cancel-reason" />
        <v-alert v-if="cancelError" type="error" variant="tonal" density="compact">{{ cancelError }}</v-alert>
        <template #actions>
          <v-btn variant="text" :disabled="busy" autofocus @click="cancelOpen = false">{{ t('common.close') }}</v-btn>
          <v-btn color="error" variant="flat" :loading="busy" data-testid="meeting-cancel-confirm" @click="cancelMeeting">{{ t('meetings.cancelConfirm') }}</v-btn>
        </template>
      </AppDialog>
      <ConfirmDialog
        v-model="deleteOpen"
        :title="t('discussions.agenda.deleteTitle', { title: agenda.title })"
        :text="t('discussions.agenda.deleteConfirm')"
        :confirm-label="t('discussions.agenda.delete')"
        destructive
        :busy="busy"
        :error="deleteError"
        confirm-testid="agenda-delete-confirm"
        data-testid="agenda-delete-dialog"
        @confirm="deleteAgenda"
      />
    </template>
  </div>
</template>

<style scoped>
.agenda-items { list-style: none; margin: 0; padding: 0; }
.mtg-rsvp { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.mtg-rsvp > .v-input { flex: 1 1 240px; }
.mtg-rsvp__btns { display: flex; flex-wrap: wrap; gap: 8px; }
.mtg-dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 0; }
.mtg-dl dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.mtg-dl dd { margin: 0; overflow-wrap: anywhere; }
.mtg-dl .pre, .pre { white-space: pre-wrap; }
.mtg-people, .mtg-decks { list-style: none; margin: 0; padding: 0; }
.mtg-people li { display: flex; align-items: center; gap: 8px; padding: 8px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.mtg-people li:first-child { border-top: 0; }
.mtg-people__name { flex: 1 1 auto; min-width: 0; }
.mtg-people__comment { flex: 0 1 40%; overflow-wrap: anywhere; }
.mtg-decks li { display: flex; align-items: center; gap: 8px; padding: 6px 0; }
.mtg-decks__q { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.mtg-slide-btns { display: flex; flex-wrap: wrap; gap: 8px; }
.mtg-extra { margin: 0; padding-left: 36px; }
@media (max-width: 599px) {
  .mtg-dl { grid-template-columns: 1fr; gap: 2px; }
  .mtg-dl dd { margin-bottom: 6px; }
  .mtg-people li { flex-wrap: wrap; }
  .mtg-people__comment { flex-basis: 100%; order: 3; }
}
.agenda-item { display: flex; align-items: center; gap: 8px; padding: 10px 8px 10px 12px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); background: rgb(var(--v-theme-surface)); }
.agenda-item:first-child { border-top: 0; }
.agenda-item__handle[draggable='true'] { cursor: grab; }
.agenda-item--dragging { opacity: .5; }
.agenda-item--over { box-shadow: inset 0 2px 0 rgb(var(--v-theme-primary)); }
.agenda-item__handle { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 36px; color: rgb(var(--v-theme-neutral-dot)); }
.agenda-item__n { flex: none; width: 28px; height: 28px; display: grid; place-items: center; border-radius: 50%; background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); font-weight: 600; font-size: .875rem; }
.agenda-item__main { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.agenda-item__meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; margin-top: 2px; }
.agenda-add { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px 12px; padding: 12px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.agenda-add > .v-input { flex: 1 1 280px; }
.agenda-add > .v-btn { margin-top: 2px; }
.mtg-topic-minutes { list-style: none; margin: 0; display: flex; flex-direction: column; gap: 16px; }
.mtg-decks__row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mtg-topic-minutes__text { white-space: pre-wrap; overflow-wrap: anywhere; padding: 6px 10px; background: rgba(var(--v-theme-on-surface), .03); border-left: 3px solid rgb(var(--v-theme-primary)); }
</style>

<style>
.print-only { display: none; }
.agenda-print .pre { white-space: pre-wrap; }
@media print {
  .no-print, .v-app-bar, .v-navigation-drawer, .v-bottom-navigation, .skip-link { display: none !important; }
  .print-only { display: block; }
  .v-main { padding: 0 !important; --v-layout-left: 0px !important; --v-layout-top: 0px !important; --v-layout-bottom: 0px !important; }
  .app-content { padding: 0 !important; }
  .v-application, body { background: #fff !important; color: #000 !important; font-family: 'IBM Plex Sans Thai', 'IBM Plex Sans', 'Thonburi', sans-serif; }
  .agenda-print h1 { font-size: 20pt; margin-bottom: 4pt; }
  .agenda-print h2 { font-size: 14pt; margin: 12pt 0 4pt; }
  .agenda-print .meta { font-size: 10pt; color: #444; }
  .print-item { break-inside: avoid; margin-bottom: 18pt; }
  .agenda-print .notes { border-bottom: 1px solid #000; min-height: 90pt; margin-top: 8pt; font-size: 10pt; }
}
</style>
