<script setup lang="ts">
import type { CalendarFeed, CalendarFeedCreated, CalendarFeedScope, ProjectListItem } from '@yoda/shared'
import CopyField from '~/components/settings/CopyField.vue'

/**
 * ปฏิทินของฉันในแอปอื่น (1.69.0, §4.9): a secret address to subscribe to in Google, Outlook or Apple Calendar. The
 * address is shown once (only its fingerprint is kept); anyone holding it sees what it shows, so it can be revoked.
 */
const { t } = useI18n()
const api = useApi()
const { dateTime: fmt } = useDateFormat()
const feeds = ref<CalendarFeed[] | null>(null)
const projects = ref<ProjectListItem[]>([])
const scope = ref<CalendarFeedScope>('me')
const projectId = ref<string | null>(null)
const busyOnly = ref(false)
/** 1.71.0: my personal entries too (my own calendar only; off unless asked). */
const includePersonal = ref(false)
const includeHr = ref(false)
const created = ref<string | null>(null)
const busy = ref(false)
const error = ref('')
const scopeItems = computed(() => [
  { value: 'me', title: t('calendar.feeds.scopeMe') },
  { value: 'project', title: t('calendar.feeds.scopeProject') },
])
const projectItems = computed(() => projects.value.map(p => ({ value: p.id, title: p.name })))

async function load() {
  try {
    feeds.value = await api<CalendarFeed[]>('/me/calendar-feeds')
  } catch {
    feeds.value = null
  }
}
onMounted(() => {
  load()
  api<ProjectListItem[]>('/projects').then((l) => { projects.value = l }).catch(() => { projects.value = [] })
})

/** Core gives a path when it does not know the portal's address; the browser's own origin completes it. */
const absolute = (url: string) => (url.startsWith('/') && typeof window !== 'undefined' ? `${window.location.origin}${url}` : url)

async function create() {
  if (scope.value === 'project' && !projectId.value) return
  busy.value = true
  error.value = ''
  created.value = null
  try {
    const r = await api<CalendarFeedCreated>('/me/calendar-feeds', { method: 'POST', body: { scope: scope.value, ...(scope.value === 'project' ? { projectId: projectId.value } : {}), busyOnly: busyOnly.value, ...(scope.value === 'me' ? { includePersonal: includePersonal.value, includeHr: includeHr.value } : {}) } })
    created.value = absolute(r.url)
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

async function revoke(f: CalendarFeed) {
  busy.value = true
  error.value = ''
  try {
    await api(`/me/calendar-feeds/${f.id}`, { method: 'DELETE' })
    created.value = null
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

const feedLabel = (f: CalendarFeed) => (f.scope === 'project' ? t('calendar.feeds.projectFeed', { name: f.projectName ?? '' }) : t('calendar.feeds.myFeed'))
</script>

<template>
  <v-card v-if="feeds" id="calendar-feeds" class="mt-6" data-testid="calendar-feeds">
    <div class="card-head"><h2>{{ t('calendar.feeds.title') }}</h2></div>
    <div class="card-body">
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('calendar.feeds.hint') }}</p>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
      <div class="feeds-form">
        <v-select v-model="scope" :items="scopeItems" :label="t('calendar.feeds.scope')" density="compact" data-testid="feeds-scope" />
        <v-select v-if="scope === 'project'" v-model="projectId" :items="projectItems" :label="t('meetings.project')" density="compact" data-testid="feeds-project" />
      </div>
      <v-switch v-model="busyOnly" color="primary" inset hide-details :label="t('calendar.feeds.busyOnly')" class="mb-2" data-testid="feeds-busy-only" />
      <v-switch v-if="scope === 'me'" v-model="includePersonal" color="primary" inset hide-details :label="t('calendar.feeds.includePersonal')" class="mb-2" data-testid="feeds-include-personal" />
      <v-switch v-if="scope === 'me'" v-model="includeHr" color="primary" inset hide-details :label="t('calendar.feeds.includeHr')" class="mb-2" data-testid="feeds-include-hr" />
      <v-btn color="primary" variant="tonal" prepend-icon="mdi-link-variant-plus" :loading="busy" :disabled="scope === 'project' && !projectId" data-testid="feeds-create" @click="create">{{ t('calendar.feeds.create') }}</v-btn>
      <div v-if="created" class="mt-4" data-testid="feeds-created">
        <CopyField :label="t('calendar.feeds.address')" :value="created" testid="feeds-url" />
        <p class="text-caption text-medium-emphasis mt-1 mb-0">{{ t('calendar.feeds.once') }}</p>
      </div>
      <ul v-if="feeds.length" class="feeds-list mt-4" data-testid="feeds-list">
        <li v-for="f in feeds" :key="f.id" class="feeds-row" data-testid="feeds-row">
          <v-icon icon="mdi-calendar-sync-outline" size="18" aria-hidden="true" />
          <div class="feeds-row__main">
            <div>{{ feedLabel(f) }}<template v-if="f.busyOnly"> · {{ t('calendar.feeds.busyOnlyShort') }}</template><template v-if="f.includePersonal"> · {{ t('calendar.feeds.withPersonal') }}</template><template v-if="f.includeHr"> · {{ t('calendar.feeds.withHr') }}</template></div>
            <div class="text-caption text-medium-emphasis">{{ t('calendar.feeds.created', { when: fmt(f.createdAt) }) }} · {{ f.lastUsedAt ? t('calendar.feeds.used', { when: fmt(f.lastUsedAt) }) : t('calendar.feeds.neverUsed') }}</div>
          </div>
          <v-btn variant="text" color="error" size="small" :disabled="busy" data-testid="feeds-revoke" @click="revoke(f)">{{ t('calendar.feeds.revoke') }}</v-btn>
        </li>
      </ul>
    </div>
  </v-card>
</template>

<style scoped>
.feeds-form { display: grid; grid-template-columns: 1fr 1fr; gap: var(--field-gap) 12px; }
.feeds-list { list-style: none; margin: 0; padding: 0; }
.feeds-row { display: flex; align-items: center; gap: 10px; padding: 6px 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.feeds-row__main { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 599px) {
  .feeds-form { grid-template-columns: 1fr; }
}
</style>
