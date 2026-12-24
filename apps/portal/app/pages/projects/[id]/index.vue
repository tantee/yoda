<script setup lang="ts">
import type { BulletinSummary, KnowledgeEntry, LiveEvent, MoveWorkItemsResult, Person, ProjectBotView, ProjectDetail, ProjectStatus, RequestInbox, WorkflowTemplateSummary, WorkItem } from '@yoda/shared'
import { debounceMax } from '~/utils/status'
import { canArchiveProject, canRestoreProject, projectArchiveBody, projectName, SHARED_SPACE_ICON } from '~/utils/projects'

const { t, locale } = useI18n()
const { me } = useMe()
const route = useRoute()
const router = useRouter()
const api = useApi()
const id = route.params.id as string
const project = ref<ProjectDetail | null>(null)
useBreadcrumb(() => (project.value ? [{ label: projectName(project.value, locale.value) }] : []))
const loadError = ref('')
const loadFailure = ref<unknown>(null)
const notFound = computed(() => (loadFailure.value as { statusCode?: number } | null)?.statusCode === 404)
const people = ref<Person[]>([])
const workItems = ref<WorkItem[] | null>(null)
const templates = ref<WorkflowTemplateSummary[]>([])
const itemsError = ref('')
const createOpen = ref(false)
const status = ref<ProjectStatus | null>(null)
const statusError = ref('')
const knowledgeTotal = ref<number | null>(null)
/** Bumped by the overdue KPI: the work items tab turns its overdue filter on. */
const overdueRequest = ref(0)
const TABS = ['status', 'items', 'requests', 'calendar', 'streams', 'releases', 'overview', 'repos', 'relations', 'appUrls', 'infra', 'knowledge', 'ai', 'bot', 'time', 'baseline'] as const
// Only staff reach project pages (a staff path), so the status tab is the default.
const tab = ref<string>(TABS.includes(route.query.tab as never) ? (route.query.tab as string) : 'status')
const statusTab = ref<{ onLive: (e: LiveEvent) => void; reloadBulletins: () => void } | null>(null)
watch(tab, (v) => router.replace({ query: { ...route.query, tab: v } }))
// A link to another tab of this page (a bulletin notice in the bell) while it is open.
watch(() => route.query.tab, (v) => {
  if (v !== tab.value && TABS.includes(v as never)) tab.value = v as string
})

const isMember = computed(() => !!project.value?.members.some(m => m.personId === me.value?.id))
const canCreate = computed(() => (isMember.value || !!me.value?.isAdmin) && project.value?.status !== 'archived')
const isPm = computed(() => !!project.value?.members.some(m => m.personId === me.value?.id && m.roles.includes('PM')))
const canManage = computed(() => !!me.value?.isAdmin || isPm.value)
/** The department's shared space (งานส่วนกลาง): its PMs are its coordinators; its items can move to a project. */
const shared = computed(() => project.value?.kind === 'shared')
/** An archived project is read only until restored: only the archive/restore action stays available to its managers. */
const canManageActive = computed(() => canManage.value && project.value?.status !== 'archived')
const canArchive = computed(() => canArchiveProject(project.value, !!me.value?.isAdmin, isPm.value))
const canRestore = computed(() => canRestoreProject(project.value, !!me.value?.isAdmin, isPm.value))
const archiveOpen = ref(false)
const restoreOpen = ref(false)
const archiveReason = ref('')
const restoreReason = ref('')
const archiveBusy = ref(false)
const archiveError = ref('')
function openArchive() {
  archiveReason.value = ''
  archiveError.value = ''
  archiveOpen.value = true
}
function openRestore() {
  restoreReason.value = ''
  archiveError.value = ''
  restoreOpen.value = true
}
async function setArchived(archived: boolean) {
  if (archiveBusy.value) return
  archiveBusy.value = true
  archiveError.value = ''
  try {
    const updated = await api<ProjectDetail>(`/projects/${id}/${archived ? 'archive' : 'restore'}`, {
      method: 'POST',
      body: projectArchiveBody(archived ? archiveReason.value : restoreReason.value),
    })
    project.value = updated
    archiveOpen.value = false
    restoreOpen.value = false
    reloadBulletins()
    await Promise.all([loadBot(), loadInboxCount()])
  } catch (e) {
    archiveError.value = t(errorKey(e))
  } finally {
    archiveBusy.value = false
  }
}
// 1.108.0, the owning unit: PMs and admins change it; while none is set they see a hint. 1.113.6: also while the tree
// is empty (the picker lets admins and HR admins add a unit, and tells others who can).
const unitOpen = ref(false)
const { load: loadOrgUnits } = useOrgUnits()
onMounted(() => loadOrgUnits())
const unitHint = computed(() => canManage.value && !project.value?.ownerUnit && project.value?.status !== 'archived')
/** Request triage (D2): with it on, only PMs and admins may create work directly; other members file a request. */
const triageOn = computed(() => project.value?.triage?.enabled !== false)
// The shared space stays open: every staff member creates its items directly.
const asRequest = computed(() => triageOn.value && !canManage.value && project.value?.kind !== 'shared')
/** A PM or admin files a request as well, unless they switch on "start work now" (1.117.2). */
const mayStart = computed(() => triageOn.value && canManage.value && project.value?.kind !== 'shared')
const inboxOpen = ref<number | null>(null)
// The shared space's inbox is for admins and PMs (security review of 1.90.0, B1): its tab shows only when it loads.
const inboxShown = ref(true)
async function loadInboxCount() {
  try {
    const r = await api<RequestInbox>(`/projects/${id}/requests`, { query: { state: 'open' } })
    inboxOpen.value = r.triage.enabled || r.requests.length ? r.requests.length : null
    inboxShown.value = true
  } catch (e) {
    inboxOpen.value = null // an older core without the inbox
    const err = e as { statusCode?: number; status?: number; response?: { status?: number } }
    if ((err?.statusCode ?? err?.status ?? err?.response?.status) === 404) {
      inboxShown.value = false
      if (tab.value === 'requests') tab.value = 'status'
    }
  }
}
function onFiled() {
  tab.value = 'requests'
  loadInboxCount()
}
/** PMs and DEVs (and admins) add and change the project's infrastructure assets. */
const canEditInfra = computed(() => !!me.value?.isAdmin || !!project.value?.members.some(m => m.personId === me.value?.id && (m.roles.includes('PM') || m.roles.includes('DEV'))))
const infraPeople = ref<Person[]>([])
watch(tab, async (v) => {
  if (v !== 'infra' || infraPeople.value.length || !canEditInfra.value) return
  infraPeople.value = people.value.length ? people.value : await api<Person[]>('/people').catch(() => [])
}, { immediate: true })
const activeList = computed(() => workItems.value?.filter(w => w.state === 'active') ?? [])
/** Coordinators and admins move any item; anyone else the items they own. */
const movable = computed(() => (canManage.value ? activeList.value : activeList.value.filter(w => w.ownerId === me.value?.id)))
const moveOpen = ref(false)
const moveResult = ref<MoveWorkItemsResult | null>(null)
function onMoved(r: MoveWorkItemsResult) {
  moveResult.value = r
  loadItems()
  loadStatusSoon()
}
const pmNames = computed(() => project.value?.members.filter(m => m.roles.includes('PM')).map(m => m.displayName) ?? [])
const activeItems = computed(() => workItems.value?.filter(w => w.state === 'active').length ?? null)

/** ประกาศ: the posts waiting for the reader's acknowledgement, on the status tab, where the board is. */
const unackedBulletins = ref(0)
async function loadBulletinCount() {
  try {
    unackedBulletins.value = (await api<BulletinSummary>(`/projects/${id}/bulletins/summary`)).unacked
  } catch {
    // the count stays as it was
  }
}
function reloadBulletins() {
  if (statusTab.value) statusTab.value.reloadBulletins()
  else void loadBulletinCount()
}

let itemsSeq = 0
async function loadItems() {
  const mine = ++itemsSeq
  try {
    const [items, tpls] = await Promise.all([
      api<WorkItem[]>(`/projects/${id}/work-items`),
      templates.value.length ? Promise.resolve(templates.value) : api<WorkflowTemplateSummary[]>('/workflow-templates'),
    ])
    if (mine !== itemsSeq) return
    workItems.value = items
    templates.value = tpls
    itemsError.value = ''
  } catch (e) {
    if (mine === itemsSeq) itemsError.value = t(errorKey(e))
  }
}

let itemsTimer: ReturnType<typeof setTimeout> | null = null
function loadItemsSoon() {
  if (itemsTimer) clearTimeout(itemsTimer)
  itemsTimer = setTimeout(loadItems, 200)
}

let statusSeq = 0
async function loadStatus() {
  const mine = ++statusSeq
  try {
    const s = await api<ProjectStatus>(`/projects/${id}/status`)
    if (mine !== statusSeq) return
    status.value = s
    statusError.value = ''
  } catch (e) {
    if (mine === statusSeq) statusError.value = t(errorKey(e))
  }
}
const loadStatusSoon = debounceMax(loadStatus, 400, 5000)

/** The knowledge tab count: one row is enough, the total comes in a header. */
async function loadKnowledgeTotal() {
  try {
    const res = await api.raw<KnowledgeEntry[]>('/knowledge', { query: { projectId: id, limit: 1 } })
    const n = Number(res.headers.get('x-total-count'))
    knowledgeTotal.value = Number.isFinite(n) ? n : null
  } catch {
    knowledgeTotal.value = null
  }
}

onBeforeUnmount(() => {
  if (itemsTimer) clearTimeout(itemsTimer)
  loadStatusSoon.cancel()
})

function onCreated(itemId: string) {
  router.push(`/work-items/${itemId}`)
}

async function load() {
  try {
    project.value = await api<ProjectDetail>(`/projects/${id}`)
    loadError.value = ''
    if (canManage.value) people.value = await api<Person[]>('/people')
  } catch (e) {
    loadError.value = t(errorKey(e))
    loadFailure.value = e
  }
}

/** บอทโครงการ (1.72.0): a member opens its chat from the page's header when it is on. */
const bot = ref<ProjectBotView | null>(null)
async function loadBot() {
  try {
    bot.value = await api<ProjectBotView>(`/projects/${id}/bot`)
  } catch {
    bot.value = null
  }
}

onMounted(() => {
  load()
  loadBot()
  loadItems()
  loadStatus()
  loadKnowledgeTotal()
  loadInboxCount()
  // The open status tab brings its own count.
  if (tab.value !== 'status') loadBulletinCount()
})

const QUIET = ['run.heartbeat', 'message.created', 'notification.created', 'status.weekly_summary_outcome']
useLiveEvents((e) => {
  if (e.projectId !== id) return
  // A post is not work: only the board and its count follow it. Others' edits and acknowledgements change no count.
  if (e.type.startsWith('bulletin.')) {
    if (statusTab.value) statusTab.value.onLive(e)
    else if (e.type !== 'bulletin.changed') void loadBulletinCount()
    return
  }
  loadItemsSoon()
  statusTab.value?.onLive(e)
  if (!QUIET.includes(e.type)) loadStatusSoon()
  if (e.type.startsWith('knowledge.')) loadKnowledgeTotal()
  if (e.type.startsWith('request.')) loadInboxCount()
}, () => {
  loadItemsSoon()
  loadStatusSoon()
  reloadBulletins()
})
</script>

<template>
  <div>
    <EmptyState
      v-if="loadError && !project && notFound"
      icon="mdi-folder-lock-outline"
      wisdom="notFound"
      :title="t('projects.notFound')"
      :text="t('projects.notFoundHint')"
      data-testid="load-error"
    >
      <v-btn color="primary" variant="flat" to="/projects">{{ t('projects.toProjects') }}</v-btn>
    </EmptyState>
    <ErrorState v-else-if="loadError && !project" :error="loadFailure" class="mb-4" data-testid="load-error" @retry="load" />
    <SkeletonDetail v-else-if="!project" />
    <template v-if="project">
      <PageHeader :title="projectName(project, locale)">
        <template #actions>
          <v-btn v-if="shared && movable.length" variant="tonal" color="primary" prepend-icon="mdi-folder-move-outline" data-testid="move-items" @click="moveOpen = true">{{ t('move.action') }}</v-btn>
          <v-btn
            v-if="bot?.canChat"
            variant="tonal"
            color="primary"
            prepend-icon="mdi-robot-happy-outline"
            :to="{ path: '/chat', query: { bot: id } }"
            data-testid="project-bot-chat"
          >{{ t('bot.chatWith', { name: bot.name }) }}</v-btn>
          <v-btn
            v-if="canArchive"
            variant="text"
            color="error"
            prepend-icon="mdi-archive-outline"
            data-testid="project-archive"
            @click="openArchive"
          >{{ t('projects.archive.action') }}</v-btn>
          <v-btn
            v-if="canRestore"
            variant="tonal"
            color="primary"
            prepend-icon="mdi-archive-arrow-up-outline"
            data-testid="project-restore"
            @click="openRestore"
          >{{ t('projects.restore.action') }}</v-btn>
          <v-btn v-if="canCreate" color="primary" prepend-icon="mdi-plus" data-testid="new-work-item" @click="createOpen = true">{{ t('workItems.new') }}</v-btn>
        </template>
        <template #meta>
          <v-chip v-if="shared" size="small" color="primary" variant="tonal" :prepend-icon="SHARED_SPACE_ICON" data-testid="shared-chip">{{ t('shared.chip') }}</v-chip>
          <StatusHealthChip v-if="status" :health="status.health" />
          <StatusChip v-if="project.status === 'archived'" kind="project" value="archived" />
          <ProjectUnitChip :unit="project.ownerUnit" size="small" :editable="canManageActive" @edit="unitOpen = true" />
          <span class="d-inline-flex align-center ga-1" data-testid="project-pm">
            <v-icon icon="mdi-account-tie-outline" size="16" aria-hidden="true" />
            <template v-if="shared">{{ pmNames.length ? t('shared.coordinators', { names: pmNames.join(', ') }) : t('shared.noCoordinator') }}</template>
            <template v-else>{{ pmNames.length ? t('projects.meta.pm', { names: pmNames.join(', ') }) : t('projects.meta.noPm') }}</template>
          </span>
          <span class="d-inline-flex align-center ga-1">
            <v-icon icon="mdi-account-multiple-outline" size="16" aria-hidden="true" />{{ t('projects.meta.members', { n: project.members.length }) }}
          </span>
          <span class="d-inline-flex align-center ga-1">
            <v-icon icon="mdi-robot-outline" size="16" aria-hidden="true" />{{ t(project.autonomy === 'auto-assign' ? 'projects.autoAssign' : 'projects.propose') }}
          </span>
        </template>
        <template #tabs>
          <v-tabs v-model="tab" density="compact" color="primary" show-arrows data-testid="project-tabs">
            <v-tab value="status" data-testid="tab-status">
              {{ t('projects.tabs.status') }}<span v-if="unackedBulletins" class="count-pill ml-2" :title="t('bulletin.unackedCount', { n: unackedBulletins })" :aria-label="t('bulletin.unackedCount', { n: unackedBulletins })" role="img" data-testid="tab-status-bulletins">{{ unackedBulletins }}</span>
            </v-tab>
            <v-tab value="items" data-testid="tab-items">
              {{ t('projects.tabs.items') }}<span v-if="activeItems !== null" class="count-pill ml-2">{{ activeItems }}</span>
            </v-tab>
            <v-tab v-if="inboxShown" value="requests" data-testid="tab-requests">
              {{ t('projects.tabs.requests') }}<span v-if="inboxOpen" class="count-pill ml-2" data-testid="tab-requests-count">{{ inboxOpen }}</span>
            </v-tab>
            <template v-if="!shared">
              <v-tab value="calendar" data-testid="tab-calendar">{{ t('projects.tabs.calendar') }}</v-tab>
              <v-tab value="streams" data-testid="tab-streams">{{ t('projects.tabs.streams') }}</v-tab>
              <v-tab value="releases" data-testid="tab-releases">{{ t('projects.tabs.releases') }}</v-tab>
            </template>
            <v-tab value="overview" data-testid="tab-overview">{{ t('projects.tabs.overview') }}</v-tab>
            <v-tab value="repos" data-testid="tab-repos">
              {{ t('projects.tabs.repos') }}<span v-if="status" class="count-pill ml-2">{{ status.repos.length }}</span>
            </v-tab>
            <v-tab v-if="!shared" value="relations" data-testid="tab-relations">{{ t('projects.tabs.relations') }}</v-tab>
            <v-tab value="appUrls" data-testid="tab-app-urls">{{ t('projects.tabs.appUrls') }}</v-tab>
            <v-tab value="infra" data-testid="tab-infra">{{ t('projects.tabs.infra') }}</v-tab>
            <v-tab value="knowledge" data-testid="tab-knowledge">
              {{ t('projects.tabs.knowledge') }}<span v-if="knowledgeTotal !== null" class="count-pill ml-2">{{ knowledgeTotal }}</span>
            </v-tab>
            <v-tab value="ai" data-testid="tab-ai">{{ t('projects.tabs.ai') }}</v-tab>
            <v-tab value="bot" data-testid="tab-bot">{{ t('projects.tabs.bot') }}</v-tab>
            <v-tab v-if="canManage" value="time" data-testid="tab-time">{{ t('projects.tabs.time') }}</v-tab>
            <v-tab v-if="canManage" value="baseline" data-testid="tab-baseline">{{ t('projects.tabs.baseline') }}</v-tab>
          </v-tabs>
        </template>
      </PageHeader>
      <v-alert v-if="project.status === 'archived'" type="info" variant="tonal" class="mb-4" data-testid="archived-banner">{{ t('projects.archivedBanner') }}</v-alert>
      <v-alert v-if="shared" type="info" variant="tonal" density="compact" :icon="SHARED_SPACE_ICON" class="mb-4" data-testid="shared-banner">{{ t('shared.about') }}</v-alert>
      <v-alert v-if="unitHint" type="warning" variant="tonal" density="compact" icon="mdi-domain-plus" class="mb-4" data-testid="owner-unit-hint">
        <div class="d-flex flex-wrap align-center ga-2">
          <span class="flex-grow-1">{{ t('units.hint') }}</span>
          <v-btn size="small" variant="flat" color="warning" data-testid="owner-unit-hint-set" @click="unitOpen = true">{{ t('units.set') }}</v-btn>
        </div>
      </v-alert>
      <v-alert v-if="moveResult" type="success" variant="tonal" density="compact" closable class="mb-4" data-testid="move-done" @click:close="moveResult = null">
        {{ t('move.done', { n: moveResult.moved.length }) }}
        <NuxtLink :to="`/projects/${moveResult.projectId}`" class="ml-1" data-testid="move-open">{{ t('move.open') }}</NuxtLink>
        <span v-if="moveResult.unassigned"> · {{ t('move.unassigned', { n: moveResult.unassigned }) }}</span>
      </v-alert>

      <v-window v-model="tab" :touch="false" class="project-window">
        <v-window-item value="status">
          <ErrorState v-if="statusError && !status" class="mb-4" data-testid="status-error" @retry="loadStatus" />
          <StatusProjectTab
            v-else
            ref="statusTab"
            :project-id="id"
            :status="status"
            :no-ai="project.noAi"
            :can-manage="canManageActive"
            @refresh="loadStatusSoon"
            @show-overdue="overdueRequest++; tab = 'items'"
            @bulletins="c => (unackedBulletins = c.unacked)"
          />
        </v-window-item>
        <v-window-item value="items">
          <ProjectWorkItemsTab
            :items="workItems"
            :templates="templates"
            :error="itemsError"
            :can-create="canCreate"
            :initial-overdue="route.query.overdue === '1'"
            :overdue-request="overdueRequest"
            @create="createOpen = true"
            @retry="loadItems"
          />
        </v-window-item>
        <v-window-item value="requests">
          <ProjectRequestsTab v-if="tab === 'requests'" :project-id="id" :templates="templates" :items="workItems" @changed="loadItems(); loadInboxCount()" />
        </v-window-item>
        <v-window-item value="calendar">
          <MeetingsCalendarView v-if="tab === 'calendar' && !shared" scope="project" :project-id="id" />
        </v-window-item>
        <v-window-item value="streams">
          <ProjectStreamsTab v-if="tab === 'streams' && !shared" :project-id="id" :members="project.members" :can-manage="canManageActive" :me-id="me?.id ?? null" @changed="loadItems" />
        </v-window-item>
        <v-window-item value="releases">
          <ProjectReleasesTab v-if="tab === 'releases' && !shared" :project-id="id" :can-manage="canManageActive" :release-branches="project.releaseBranches" @changed="load" />
        </v-window-item>
        <v-window-item value="overview">
          <ProjectMembersTab :project="project" :people="people" :can-manage="canManageActive" @changed="load" />
        </v-window-item>
        <v-window-item value="repos">
          <ProjectReposTab :project-id="id" :can-manage="canManageActive" :can-import="canCreate" @changed="loadStatusSoon" />
        </v-window-item>
        <v-window-item value="relations">
          <XpRelationsTab v-if="tab === 'relations' && !shared" :project-id="id" :members="project.members" />
        </v-window-item>
        <v-window-item value="appUrls">
          <ProjectTestEnvironmentCard :project-id="id" :can-manage="canManageActive" />
          <ProjectAppUrlsTab :project-id="id" :can-manage="canManageActive" />
        </v-window-item>
        <v-window-item value="infra">
          <InfraTab v-if="tab === 'infra'" :project-id="id" :can-edit="canEditInfra && project.status !== 'archived'" :can-manage="canManageActive" :people="infraPeople" />
        </v-window-item>
        <v-window-item value="knowledge">
          <ProjectKnowledgeTab :project-id="id" :is-member="isMember" :can-manage="canManageActive" @changed="loadKnowledgeTotal" />
        </v-window-item>
        <v-window-item value="ai">
          <ProjectAiSettings :project="project" :can-manage="!!me?.isAdmin && project.status !== 'archived'" :can-tune="canManageActive" @changed="load" />
          <ProjectCoordinatorSettings v-if="tab === 'ai' && project.kind !== 'shared'" :project-id="id" />
        </v-window-item>
        <v-window-item value="bot">
          <ProjectBotTab v-if="tab === 'bot'" :project-id="id" @changed="v => (bot = v)" />
        </v-window-item>
        <v-window-item v-if="canManage" value="time">
          <TimesheetProjectTab v-if="tab === 'time'" :project-id="id" />
        </v-window-item>
        <v-window-item v-if="canManage" value="baseline">
          <!-- 1.83.0: the project's part of the agent baseline (its PM): instructions, memory, org items on or off. -->
          <BaselineScope v-if="tab === 'baseline'" :project-id="id" :can-edit="canManageActive" :is-admin="!!me?.isAdmin" />
        </v-window-item>
      </v-window>

      <ProjectOwnerUnitDialog v-if="canManage" v-model="unitOpen" :project="project" @changed="load" />
      <ProjectMoveItemsDialog v-if="shared" v-model="moveOpen" :project-id="id" :items="movable" @moved="onMoved" />
      <WorkItemCreateDialog
        v-model="createOpen"
        :project-id="id"
        :templates="templates"
        :members="project.members"
        :default-owner-id="isMember ? me?.id : (project.members.find(m => m.roles.includes('PM')) ?? project.members[0])?.personId"
        :owner-required="!isMember"
        :as-request="asRequest"
        :may-start="mayStart"
        @created="onCreated"
        @filed="onFiled"
      />
      <AppDialog
        v-model="archiveOpen"
        :title="t('projects.archive.title', { name: projectName(project, locale) })"
        :busy="archiveBusy"
        :dirty="!!archiveReason.trim()"
        data-testid="project-archive-dialog"
      >
        <v-alert v-if="archiveError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="project-archive-error">{{ archiveError }}</v-alert>
        <p class="text-body-2 mb-3">{{ t('projects.archive.message') }}</p>
        <v-textarea v-model="archiveReason" :label="t('projects.archive.reason')" rows="2" auto-grow data-testid="project-archive-reason" />
        <template #actions>
          <v-btn variant="text" :disabled="archiveBusy" @click="archiveOpen = false">{{ t('common.cancel') }}</v-btn>
          <v-btn color="error" variant="flat" :loading="archiveBusy" data-testid="project-archive-confirm" @click="setArchived(true)">{{ t('projects.archive.confirm') }}</v-btn>
        </template>
      </AppDialog>
      <AppDialog
        v-model="restoreOpen"
        :title="t('projects.restore.title', { name: projectName(project, locale) })"
        :busy="archiveBusy"
        :dirty="!!restoreReason.trim()"
        data-testid="project-restore-dialog"
      >
        <v-alert v-if="archiveError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="project-restore-error">{{ archiveError }}</v-alert>
        <p class="text-body-2 mb-3">{{ t('projects.restore.message') }}</p>
        <v-textarea v-model="restoreReason" :label="t('projects.restore.reason')" rows="2" auto-grow data-testid="project-restore-reason" />
        <template #actions>
          <v-btn variant="text" :disabled="archiveBusy" @click="restoreOpen = false">{{ t('common.cancel') }}</v-btn>
          <v-btn color="primary" variant="flat" :loading="archiveBusy" data-testid="project-restore-confirm" @click="setArchived(false)">{{ t('projects.restore.confirm') }}</v-btn>
        </template>
      </AppDialog>
    </template>
  </div>
</template>

<style scoped>
/* v-window clips its items: room for the floating labels of the filter fields at the top of a tab. */
.project-window :deep(.v-window-item) { padding-top: 8px; }
/* `clip`, not `hidden`: still clips the slide, but is not a scroll container, so sticky parts of a tab (the
   knowledge sidebar) stick to the page instead of to the window. */
.project-window { overflow: clip; }
</style>
