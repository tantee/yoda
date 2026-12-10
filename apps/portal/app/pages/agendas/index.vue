<script setup lang="ts">
import type { Agenda } from '@yoda/shared'
import { splitAgendas } from '~/utils/agendas'
import { RESPONSE_COLOR, timeRange } from '~/utils/meetings'

/**
 * การประชุม (1.68.0): meetings I am in by default (ของฉัน), or every meeting I may see (ทั้งหมด); any member of staff
 * books one (D9). Private meetings of others never show.
 */
const { t } = useI18n()
const api = useApi()
const router = useRouter()
const route = useRoute()

const agendas = ref<Agenda[]>([])
const loaded = ref(false)
const loadError = ref('')
const loadFailure = ref<unknown>(null)
const createOpen = ref(false)
const scope = ref<'mine' | 'all'>(route.query.scope === 'all' ? 'all' : 'mine')

const { date } = useDateFormat()

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const list = await api<Agenda[]>('/agendas', { query: scope.value === 'mine' ? { mine: 'true' } : {} })
    if (mine !== seq) return
    agendas.value = list
    loaded.value = true
    loadError.value = ''
  } catch (e) {
    if (mine !== seq) return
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
watch(scope, (v) => {
  router.replace({ query: { ...route.query, scope: v === 'all' ? 'all' : undefined } })
  void load()
})
useLiveEvents((e) => {
  if (e.type.startsWith('discussion.') || e.type === 'notification.created') loadSoon()
}, loadSoon)

const groups = computed(() => splitAgendas(agendas.value, Date.now()))
/** `14 ธ.ค. 2569 14:00–15:00`. */
const when = (a: Agenda) => `${date(a.meetingAt)} ${timeRange({ start: a.meetingAt, end: a.endsAt || null, allDay: false })}`

async function onSaved(a: Agenda) {
  await router.push(`/agendas/${a.id}`)
}
</script>

<template>
  <div>
    <PageHeader :title="t('meetings.title')">
      <template #actions>
        <v-btn variant="outlined" prepend-icon="mdi-calendar-month-outline" to="/calendar" data-testid="agendas-calendar">{{ t('calendar.title') }}</v-btn>
        <v-btn color="primary" prepend-icon="mdi-plus" data-testid="agenda-new" @click="createOpen = true">{{ t('meetings.new') }}</v-btn>
      </template>
    </PageHeader>

    <v-btn-toggle v-model="scope" mandatory density="compact" variant="outlined" color="primary" class="mb-4" data-testid="agendas-scope">
      <v-btn value="mine" size="small">{{ t('meetings.mine') }}</v-btn>
      <v-btn value="all" size="small">{{ t('meetings.all') }}</v-btn>
    </v-btn-toggle>

    <ErrorState v-if="loadError && !loaded" :error="loadFailure" data-testid="load-error" @retry="load" />
    <v-card v-else-if="!loaded" data-testid="agendas-loading"><SkeletonList :rows="3" /></v-card>
    <EmptyState
      v-else-if="!agendas.length"
      wisdom="empty"
      icon="mdi-calendar-text-outline"
      :title="t('meetings.empty')"
      :text="t('meetings.emptyText')"
      data-testid="agendas-empty"
    >
      <v-btn color="primary" prepend-icon="mdi-plus" @click="createOpen = true">{{ t('meetings.new') }}</v-btn>
    </EmptyState>
    <template v-else>
      <template v-for="group in [{ key: 'upcoming', rows: groups.upcoming }, { key: 'past', rows: groups.past }]" :key="group.key">
        <section v-if="group.rows.length" class="mb-6">
          <h2 class="agenda-group">{{ t(`discussions.agenda.${group.key}`) }}<span class="count-pill ml-2">{{ group.rows.length }}</span></h2>
          <v-card :data-testid="`agendas-${group.key}`">
            <ul class="agenda-list">
              <li v-for="a in group.rows" :key="a.id" data-testid="agenda-row" :class="{ 'agenda-row--past': group.key === 'past', 'agenda-row--cancelled': a.state === 'cancelled' }">
                <div class="agenda-row__date" aria-hidden="true">
                  <v-icon :icon="a.visibility === 'private' ? 'mdi-lock-outline' : 'mdi-calendar-text-outline'" size="20" />
                </div>
                <div class="agenda-row__main">
                  <NuxtLink :to="`/agendas/${a.id}`" class="row-link">{{ a.title }}</NuxtLink>
                  <div class="text-caption text-medium-emphasis">
                    {{ when(a) }}<template v-if="a.location"> · {{ a.location }}</template><template v-if="a.projectName"> · {{ a.projectName }}</template>
                  </div>
                </div>
                <v-chip v-if="a.state === 'cancelled'" size="x-small" variant="tonal" color="error">{{ t('meetings.state.cancelled') }}</v-chip>
                <v-chip v-else-if="a.myResponse && a.myResponse !== 'accepted'" size="x-small" variant="tonal" :color="RESPONSE_COLOR[a.myResponse]">{{ t(`meetings.response.${a.myResponse}`) }}</v-chip>
                <span class="text-body-2 text-medium-emphasis text-no-wrap">{{ t('discussions.agenda.items', { n: a.items.length }) }}</span>
              </li>
            </ul>
          </v-card>
        </section>
      </template>
    </template>

    <MeetingsMeetingDialog v-model="createOpen" @saved="onSaved" />
  </div>
</template>

<style scoped>
.agenda-group { display: flex; align-items: center; margin: 0 0 8px; font-size: 1rem; font-weight: 600; }
.agenda-list { list-style: none; margin: 0; padding: 0; }
.agenda-list li { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.agenda-list li:first-child { border-top: 0; }
.agenda-row__date { flex: none; display: grid; place-items: center; width: 36px; height: 36px; border-radius: 8px; background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-primary)); }
.agenda-row--past .agenda-row__date { background: rgb(var(--v-theme-neutral-soft)); color: rgb(var(--v-theme-neutral)); }
.agenda-row--cancelled .row-link { text-decoration: line-through; }
.agenda-row__main { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
</style>
