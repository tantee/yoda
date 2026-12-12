<script setup lang="ts">
import { ExtensionSession } from '@yoda/shared'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { onConnectClick } from '../connect/connect'
import { checkVersion, installedPackage, type InstalledPackage } from '../sw/api'
import { profiles as loadProfiles, type Profile } from '../sw/store'
import { saveLocale, type Locale } from '../i18n'
import { onRecordClick, startErrorKey } from './record'
import { grantPattern, siteOf } from '../sw/capture-errors'
import { resolveTargetTab } from './target'
import { checkForUpdate, reloadBlock, reloadForUpdate, type ReloadBlock, type UpdateResult } from '../update/check'

/** The toolbar popup (mockup extension-popup.html): which Yoda and project, capture, and the report actions. */
const { t, locale } = useI18n()
const list = ref<Profile[]>([])
/** The popup's "profile" for standalone mode (no Yoda): reports are saved in this browser. */
const LOCAL = 'local'
const profileId = ref<string | null>(null)
const standalone = computed(() => profileId.value === LOCAL)
const savedCount = ref(0)
const choices = computed(() => [...list.value.map((p) => ({ id: p.id, name: p.name })), { id: LOCAL, name: t('popup.local.choice') }])
const session = ref<ExtensionSession | null>(null)
const projectId = ref<string | null>(null)
const tabId = ref<number | null>(null)
const tabUrl = ref('')
const capture = ref<{ state: string; stoppedReason?: string; stoppedAt?: number } | null>(null)
const counts = ref<{ console: number; errors: number; failedRequests: number } | null>(null)
const attach = ref({ console: true, network: true })
const busy = ref('')
const error = ref('')
const reachable = ref(true)
/** The mapping for this page (sw/rules.ts): the profile and project it picks, and whether it is production. */
const resolved = ref<{
  production: boolean
  videoAllowed: boolean
  bufferAllowed?: boolean
  profileId: string | null
  projectId: string | null
  via: 'rule' | 'repo' | null
  standalone?: { videoAllowed: boolean; bufferAllowed: boolean }
} | null>(null)
/** Video and the buffer for the chosen mode: standalone allows any web page not known to be production. */
const videoAllowed = computed(() => (standalone.value ? resolved.value?.standalone?.videoAllowed : resolved.value?.videoAllowed) === true)
const bufferAllowed = computed(() => (standalone.value ? resolved.value?.standalone?.bufferAllowed : resolved.value?.bufferAllowed) === true)
/** A capture can start: connected with a session, or standalone. */
const ready = computed(() => standalone.value || !!session.value)
const production = computed(() => resolved.value?.production === true)
/** A clip in progress (the offscreen document records it; the worker keeps the job). */
const clip = ref<{ tabId: number; startedAt: number } | null>(null)
const now = ref(Date.now())
/** The replay buffer (D1), when armed: on which tab (the offscreen document holds the video, in memory). */
const buffer = ref<{ tabId: number; startedAt: number } | null>(null)
const bufferHere = computed(() => !!buffer.value && buffer.value.tabId === tabId.value)
const maxSeconds = computed(() => (standalone.value ? 30 : (session.value?.limits.maxVideoSeconds ?? 30)))

const profile = computed(() => list.value.find((p) => p.id === profileId.value) ?? null)
/** Open reports (an editor tab each) the next capture can join (1.38), and the one chosen ('' = a new report). */
type OpenDraft = { id: string; profileId: string; title: string; captures: number; mediaFiles: number }
const openDrafts = ref<OpenDraft[]>([])
const addTo = ref('')
/** The button the editor asked for ("Add screenshot/video"), shown as the main one. */
const wanted = ref<string | null>(null)
const addChoices = computed(() => [
  { value: '', title: t('popup.targetNew'), subtitle: '' },
  ...openDrafts.value.map((d) => ({ value: d.id, title: t('popup.targetAdd', { title: d.title.trim() || t('popup.untitled') }), subtitle: t('popup.addCount', { n: d.captures }) })),
])
const adding = computed(() => !!addTo.value && openDrafts.value.some((d) => d.id === addTo.value))
const ADD_KEY = 'editor.addTo'
async function loadOpenDrafts() {
  const r = (await chrome.runtime.sendMessage({ type: 'drafts.open' }).catch(() => null)) as { ok: boolean; drafts?: OpenDraft[] } | null
  openDrafts.value = r?.ok ? (r.drafts ?? []) : []
  // The editor's "Add screenshot/video" (within the last 30 minutes) picks its report and button here.
  const intent = (await chrome.storage.session.get(ADD_KEY).catch(() => ({})) as Record<string, { draftId?: string; kind?: string; at?: number } | undefined>)[ADD_KEY]
  if (intent?.draftId && openDrafts.value.some((d) => d.id === intent.draftId) && Date.now() - (intent.at ?? 0) < 30 * 60_000) {
    addTo.value = intent.draftId
    wanted.value = intent.kind ?? null
  } else if (!openDrafts.value.some((d) => d.id === addTo.value)) addTo.value = ''
}
/** The open report a capture joins, when one is chosen. */
const draftTarget = () => (adding.value ? { draftId: addTo.value } : {})
const tone = (kind: string, main = false) => (wanted.value ? (wanted.value === kind ? 'flat' : 'tonal') : main ? 'flat' : 'tonal')
/** Where a capture goes: a Yoda profile's id, or none (standalone). */
const target = computed(() => (standalone.value ? undefined : profile.value?.id))
const canCapture = computed(() => standalone.value || !!profile.value)
/** This copy's version, content hash and store (read on mount): the update check compares package content. */
const installed = ref<InstalledPackage>({ version: chrome.runtime.getManifest().version_name ?? '0.0.0', contentHash: null, store: null })
void installedPackage().then((p) => (installed.value = p))
const version = computed(() => (session.value ? checkVersion(session.value, installed.value) : 'ok'))
const webPage = computed(() => /^https?:/i.test(tabUrl.value))
/** This page's site, and whether the extension may read it (a granted origin): a recording follows the tab to granted sites only. */
const site = computed(() => siteOf(tabUrl.value) ?? '')
const sitePattern = computed(() => grantPattern(tabUrl.value))
const siteGranted = ref(true)
/** Offered where video is allowed (never on production: the profile's URL rules decide) and the site can be granted. */
const offerGrant = computed(() => webPage.value && !production.value && videoAllowed.value && !!sitePattern.value && !siteGranted.value && !clip.value)
async function checkSite() {
  siteGranted.value = sitePattern.value ? await chrome.permissions.contains({ origins: [sitePattern.value] }).catch(() => true) : true
}
/** One click: Chrome asks, then the site is on the list (options, Sites) and the tab's address stays readable there. */
function grantSite() {
  if (!sitePattern.value) return
  // No await before this call: permissions.request needs the click.
  void chrome.permissions.request({ origins: [sitePattern.value] }).then(
    (ok) => (siteGranted.value = ok),
    () => (siteGranted.value = false),
  )
}
/** A failed start, said with its reason and the page's site. */
function startError(r: { error?: string; detail?: string } | null | undefined): string {
  return t(`popup.error.${startErrorKey(r?.error)}`, { site: site.value || '—', detail: r?.detail ?? '—' })
}

async function load() {
  list.value = await loadProfiles()
  const saved = (await chrome.storage.local.get(['popup.profile', 'popup.attach']))
  profileId.value = saved['popup.profile'] === LOCAL ? LOCAL : ((list.value.find((p) => p.id === saved['popup.profile']) ?? list.value.find((p) => p.isDefault) ?? list.value[0])?.id ?? null)
  void countSaved()
  if (saved['popup.attach']) attach.value = saved['popup.attach'] as typeof attach.value
  tabId.value = await resolveTargetTab(location.search, async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]!)
  try {
    tabUrl.value = (await chrome.tabs.get(tabId.value)).url ?? ''
  } catch {
    tabUrl.value = ''
  }
  if (webPage.value) {
    // Opening the popup refreshes the Yoda mappings (their ttl otherwise).
    const r = (await chrome.runtime.sendMessage({ type: 'mapping.resolve', tabId: tabId.value, refresh: true })) as { ok: boolean; resolved?: typeof resolved.value }
    resolved.value = r?.ok ? (r.resolved ?? null) : null
    const mapped = list.value.find((p) => p.id === resolved.value?.profileId)
    if (mapped && !standalone.value) profileId.value = mapped.id
    // On production, logs go only when the tester turns them on for this report.
    if (production.value) attach.value = { console: false, network: false }
  }
  await Promise.all([loadSession(), refreshCapture(), refreshClip(), refreshBuffer(), checkSite(), loadOpenDrafts()])
}

async function refreshClip() {
  const r = (await chrome.runtime.sendMessage({ type: 'video.state' })) as { ok: boolean; clip?: typeof clip.value }
  clip.value = r?.clip ?? null
  if (clip.value && !ticker) ticker = setInterval(() => (now.value = Date.now()), 500)
}
async function refreshBuffer() {
  const r = (await chrome.runtime.sendMessage({ type: 'buffer.state' })) as { ok: boolean; buffer?: typeof buffer.value }
  buffer.value = r?.buffer ?? null
}


async function countSaved() {
  try {
    const { listReports } = await import('../local/reports')
    savedCount.value = (await listReports()).filter((r) => !r.sent).length
  } catch {
    savedCount.value = 0
  }
}

function chooseStandalone() {
  profileId.value = LOCAL
  void Promise.all([loadSession(), refreshCapture(), refreshClip(), refreshBuffer()])
}

function openSaved() {
  void chrome.tabs.create({ url: chrome.runtime.getURL('src/reports/index.html') })
  window.close()
}

function armBuffer() {
  if (tabId.value === null || !canCapture.value) return
  const message = { type: 'buffer.arm', tabId: tabId.value, profileId: target.value, projectId: standalone.value ? undefined : (projectId.value ?? undefined), attach: attach.value }
  busy.value = 'buffer.arm'
  error.value = ''
  // No await before this call: the tabCapture request needs the click.
  void onRecordClick(() => chrome.runtime.sendMessage(message) as Promise<{ ok: boolean; error?: string; detail?: string }>).then(async (r) => {
    busy.value = ''
    if (!r?.ok) error.value = startError(r)
    await refreshBuffer()
  })
}

async function saveBuffer() {
  busy.value = 'buffer.save'
  error.value = ''
  const r = (await chrome.runtime.sendMessage({ type: 'buffer.save', ...draftTarget() })) as { ok: boolean; error?: string }
  busy.value = ''
  if (r?.ok) return window.close()
  error.value = t('popup.error.save_failed')
  await refreshBuffer()
}

async function stopBuffer() {
  busy.value = 'buffer.stop'
  await chrome.runtime.sendMessage({ type: 'buffer.disarm' })
  busy.value = ''
  await refreshBuffer()
}

let ticker: ReturnType<typeof setInterval> | null = null
onBeforeUnmount(() => ticker && clearInterval(ticker))

function record() {
  if (tabId.value === null || !canCapture.value) return
  const message = { type: 'video.start', tabId: tabId.value, profileId: target.value, projectId: standalone.value ? undefined : (projectId.value ?? undefined), attach: attach.value, maxSeconds: maxSeconds.value, ...draftTarget() }
  busy.value = 'record'
  error.value = ''
  // No await before this call: the tabCapture request needs the click.
  void onRecordClick(() => chrome.runtime.sendMessage(message) as Promise<{ ok: boolean; error?: string; detail?: string }>).then((r) => {
    busy.value = ''
    if (r?.ok) window.close()
    else error.value = startError(r)
  })
}

async function stopRecording() {
  busy.value = 'stop'
  await chrome.runtime.sendMessage({ type: 'video.stop' })
  busy.value = ''
  window.close()
}

async function loadSession() {
  session.value = null
  error.value = ''
  reachable.value = true
  if (!profile.value || profile.value.needsReconnect) return
  const r = (await chrome.runtime.sendMessage({ type: 'session.get', profileId: profile.value.id })) as { ok: boolean; session?: unknown; error?: string }
  reachable.value = !!r?.ok
  if (!r?.ok) {
    if (r?.error === 'reconnect') list.value = await loadProfiles()
    return
  }
  session.value = ExtensionSession.parse(r.session)
  const last = (await chrome.storage.local.get(`popup.project.${profile.value.id}`))[`popup.project.${profile.value.id}`] as string | undefined
  const mappedProject = resolved.value?.profileId === profile.value.id ? resolved.value.projectId : null
  projectId.value = session.value.projects.find((p) => p.id === mappedProject)?.id ?? session.value.projects.find((p) => p.id === last)?.id ?? session.value.projects[0]?.id ?? null
}

async function refreshCapture() {
  if (tabId.value === null) return
  const r = (await chrome.runtime.sendMessage({ type: 'capture.state', tabId: tabId.value })) as { ok: boolean; state?: typeof capture.value; counts?: typeof counts.value }
  capture.value = r?.state ?? null
  counts.value = r?.counts ?? null
}

watch(profileId, (id) => {
  if (id) void chrome.storage.local.set({ 'popup.profile': id })
})
watch(projectId, (id) => {
  if (id && profile.value) void chrome.storage.local.set({ [`popup.project.${profile.value.id}`]: id })
})
// The production default (logs off) is not remembered as the tester's choice.
watch(attach, (a) => !production.value && void chrome.storage.local.set({ 'popup.attach': a }), { deep: true })

async function arm() {
  if (tabId.value === null) return
  busy.value = 'arm'
  error.value = ''
  const r = (await chrome.runtime.sendMessage({ type: 'capture.arm', tabId: tabId.value })) as { ok: boolean; error?: string }
  busy.value = ''
  if (!r?.ok) error.value = t('popup.error.arm')
  await refreshCapture()
}

async function start(type: 'capture.screenshot' | 'capture.region' | 'capture.fullPage' | 'capture.textOnly') {
  if (tabId.value === null || !canCapture.value) return
  busy.value = type
  error.value = ''
  const into = type === 'capture.textOnly' ? {} : draftTarget()
  const r = (await chrome.runtime.sendMessage({ type, tabId: tabId.value, profileId: target.value, projectId: standalone.value ? undefined : (projectId.value ?? undefined), attach: attach.value, ...into })) as { ok: boolean; error?: string }
  busy.value = ''
  if (r?.ok) {
    if ('draftId' in into) await chrome.storage.session.remove(ADD_KEY).catch(() => undefined)
    window.close()
  } else error.value = t(r?.error === 'tab_changed' ? 'popup.error.tabChanged' : r?.error === 'draft_full' || r?.error === 'draft_missing' ? `popup.error.${r.error}` : 'popup.error.capture')
}

function reconnect() {
  if (!profile.value) return
  // This click carries the user activation the permission and auth window need: nothing is awaited before it.
  void onConnectClick(profile.value.url).then(async (r) => {
    list.value = await loadProfiles()
    if (r.ok) await loadSession()
  })
}

function openOptions() {
  void chrome.runtime.openOptionsPage()
}

async function switchLocale(value: string) {
  const l: Locale = value === 'en' ? 'en' : 'th'
  locale.value = l
  await saveLocale(l)
}

/** "Check for updates" (the header menu): asks the store now, and on an update offers to reload the extension. */
const updateCheck = ref<UpdateResult | null>(null)
const checking = ref(false)
const reloadBlocked = ref<ReloadBlock | null>(null)
async function checkUpdates() {
  checking.value = true
  reloadBlocked.value = null
  updateCheck.value = null
  updateCheck.value = await checkForUpdate()
  checking.value = false
}
/** A reload ends a clip, the buffer and a capture under way; open reports are saved and open again (update/check.ts). */
async function applyUpdate() {
  await Promise.all([refreshClip(), refreshBuffer()])
  reloadBlocked.value = reloadBlock({ recording: !!clip.value, buffer: !!buffer.value, capturing: busy.value !== '' })
  if (reloadBlocked.value) return
  busy.value = 'reload'
  const r = await reloadForUpdate()
  // Still here: a report is being sent or saved.
  busy.value = ''
  if (r === 'sending') reloadBlocked.value = 'sending'
}

onMounted(load)
</script>

<template>
  <v-app>
    <v-main>
      <div class="popup" data-testid="popup">
        <header class="popup__head">
          <img src="/icons/32.png" width="24" height="24" alt="" />
          <span class="popup__name">{{ t('app.name') }}</span>
          <v-spacer />
          <v-btn-toggle :model-value="locale" density="compact" mandatory variant="text" @update:model-value="switchLocale">
            <v-btn value="th" size="x-small" data-testid="lang-th">ไทย</v-btn>
            <v-btn value="en" size="x-small" data-testid="lang-en">EN</v-btn>
          </v-btn-toggle>
          <v-menu location="bottom end">
            <template #activator="{ props: menuProps }">
              <v-btn v-bind="menuProps" icon="mdi-dots-vertical" variant="text" size="small" density="comfortable" :aria-label="t('popup.updates.menu')" data-testid="popup-menu" />
            </template>
            <v-list density="compact" data-testid="popup-menu-list">
              <v-list-item prepend-icon="mdi-information-outline" :title="t('popup.updates.version', { v: installed.version })" disabled data-testid="popup-version" />
              <v-list-item prepend-icon="mdi-update" :title="t('popup.updates.check')" data-testid="popup-check-update" @click="checkUpdates" />
            </v-list>
          </v-menu>
        </header>

        <div v-if="checking || updateCheck" class="px-3 pt-2" data-testid="popup-update-check">
          <v-alert v-if="checking" type="info" variant="tonal" density="compact" data-testid="popup-update-checking">{{ t('popup.updates.checking') }}</v-alert>
          <v-alert v-else-if="updateCheck?.status === 'no_update'" type="success" variant="tonal" density="compact" closable data-testid="popup-update-none" @click:close="updateCheck = null">{{ t('popup.updates.upToDate', { v: installed.version }) }}</v-alert>
          <v-alert v-else-if="updateCheck?.status === 'update_available'" type="info" variant="tonal" density="compact" data-testid="popup-update-ready">
            {{ t('popup.updates.available', { v: updateCheck.version ?? '' }) }}
            <div class="text-caption mt-1">{{ t('popup.updates.reloadNote') }}</div>
            <div v-if="reloadBlocked" class="text-caption text-error mt-1" data-testid="popup-update-blocked">{{ t(`popup.updates.blocked.${reloadBlocked}`) }}</div>
            <v-btn class="mt-2" size="small" color="primary" variant="flat" prepend-icon="mdi-restart" :loading="busy === 'reload'" data-testid="popup-update-reload" @click="applyUpdate">{{ t('popup.updates.reload') }}</v-btn>
          </v-alert>
          <v-alert v-else-if="updateCheck?.status === 'throttled'" type="warning" variant="tonal" density="compact" closable data-testid="popup-update-throttled" @click:close="updateCheck = null">{{ t('popup.updates.throttled') }}</v-alert>
          <v-alert v-else-if="updateCheck?.status === 'not_store'" type="info" variant="tonal" density="compact" closable data-testid="popup-update-not-store" @click:close="updateCheck = null">{{ t('popup.updates.notStore') }}</v-alert>
          <v-alert v-else-if="updateCheck" type="warning" variant="tonal" density="compact" closable data-testid="popup-update-error" @click:close="updateCheck = null">{{ t('popup.updates.error') }}</v-alert>
        </div>

        <div v-if="!list.length && !standalone" class="pa-3" data-testid="popup-empty">
          <p class="text-body-2 mb-3">{{ t('popup.chooseMode') }}</p>
          <button type="button" class="popup__mode" data-testid="popup-connect" @click="openOptions">
            <v-icon icon="mdi-link-variant" color="primary" />
            <span><strong>{{ t('connect.submit') }}</strong><br /><span class="text-caption text-medium-emphasis">{{ t('popup.connectHint') }}</span></span>
          </button>
          <button type="button" class="popup__mode" data-testid="popup-standalone" @click="chooseStandalone">
            <v-icon icon="mdi-laptop" color="primary" />
            <span><strong>{{ t('popup.local.choice') }}</strong><br /><span class="text-caption text-medium-emphasis">{{ t('popup.local.hint') }}</span></span>
          </button>
        </div>

        <template v-else-if="profile || standalone">
          <div class="popup__section">
            <v-select v-if="list.length" v-model="profileId" :items="choices" item-title="name" item-value="id" :label="t('popup.reportTo')" hide-details data-testid="popup-profile" @update:model-value="loadSession" />
            <div v-else class="popup__profile" data-testid="popup-profile">
              <v-icon icon="mdi-laptop" size="16" color="primary" />
              <span class="text-body-2">{{ t('popup.local.choice') }}</span>
              <v-spacer />
              <v-btn variant="text" size="x-small" data-testid="popup-connect" @click="openOptions">{{ t('connect.submit') }}</v-btn>
            </div>
          </div>
          <div v-if="standalone" class="popup__section popup__local text-caption" data-testid="popup-local">
            <v-icon icon="mdi-shield-lock-outline" size="14" /> {{ t('popup.local.note') }}
          </div>

          <v-alert v-if="profile?.needsReconnect" type="info" variant="tonal" density="compact" class="mx-3 mb-2" data-testid="popup-reconnect-needed">
            {{ t('popup.reconnectText') }}
            <template #append><v-btn size="small" color="primary" variant="flat" data-testid="reconnect" @click="reconnect">{{ t('connect.reconnect') }}</v-btn></template>
          </v-alert>
          <v-alert v-else-if="!standalone && !reachable" type="warning" variant="tonal" density="compact" class="mx-3 mb-2" data-testid="popup-unreachable">{{ t('popup.unreachable') }}</v-alert>
          <!-- A store install updates from its store, on the browser's schedule: nothing to install by hand. -->
          <v-alert v-if="version === 'update_available' && installed.store" type="info" variant="tonal" density="compact" class="mx-3 mb-2" data-testid="popup-update-store">{{ t(installed.store === 'edge' ? 'popup.updateEdge' : 'popup.updateChrome', { v: session?.latestExtension?.version ?? '' }) }}</v-alert>
          <v-alert v-else-if="version === 'update_available'" type="info" variant="tonal" density="compact" class="mx-3 mb-2" data-testid="popup-update">{{ t('popup.update', { v: session?.latestExtension?.version ?? '' }) }}
            <a v-if="profile" :href="`${profile.url.replace(/\/+$/, '')}/reporter`" target="_blank" rel="noopener" data-testid="popup-update-open">{{ t('popup.updateOpen') }}</a></v-alert>
          <v-alert v-if="version === 'api_too_new'" type="error" variant="tonal" density="compact" class="mx-3 mb-2" data-testid="popup-too-old">{{ t('popup.tooOld') }}</v-alert>

          <v-alert v-if="production" type="error" variant="tonal" density="compact" class="mx-3 mb-2" data-testid="popup-production">{{ t('review.production') }}</v-alert>

          <div v-if="!standalone" class="popup__section">
            <v-select v-model="projectId" :items="session?.projects ?? []" item-title="name" item-value="id" :label="t('report.project')" hide-details :disabled="!session" data-testid="popup-project" />
          </div>

          <div v-if="clip" class="popup__section text-caption" data-testid="popup-recording">
            <v-icon icon="mdi-record" color="error" size="14" /> {{ t('popup.recording', { s: Math.min(maxSeconds, Math.floor((now - clip.startedAt) / 1000)) }) }}
          </div>
          <div v-if="buffer" class="popup__section text-caption" data-testid="popup-buffer">
            <v-icon icon="mdi-history" color="error" size="14" /> {{ bufferHere ? t('popup.buffer.on') : t('popup.buffer.otherTab') }}
          </div>
          <div class="popup__section text-caption" data-testid="popup-capture">
            <template v-if="!webPage">{{ t('popup.notWebPage') }}</template>
            <template v-else-if="capture?.state === 'armed'">
              <v-icon icon="mdi-record-circle" color="error" size="14" /> {{ t('popup.armed') }}
              <span v-if="counts" data-testid="popup-counts">· {{ t('popup.counts', { e: counts.errors, n: counts.failedRequests }) }}</span>
            </template>
            <template v-else-if="capture?.state === 'stopped'">{{ t('popup.stopped', { reason: t(`popup.stoppedReason.${capture.stoppedReason}`) }) }}</template>
            <template v-else>{{ t('popup.notArmed') }}</template>
          </div>

          <div v-if="openDrafts.length" class="popup__section popup__target" data-testid="popup-target">
            <v-select
              v-model="addTo"
              :items="addChoices"
              item-title="title"
              item-value="value"
              :label="t('popup.target')"
              hide-details
              density="compact"
              data-testid="popup-target-select"
            >
              <template #selection="{ item }"><span class="popup__ellipsis">{{ item.title }}</span></template>
              <template #item="{ props: itemProps, item }">
                <v-list-item v-bind="itemProps" :subtitle="item.raw.subtitle" class="popup__wrap" :data-testid="`popup-target-${item.raw.value || 'new'}`" />
              </template>
            </v-select>
            <div v-if="adding" class="text-caption text-medium-emphasis mt-1" data-testid="popup-adding">{{ t('popup.addingHint') }}</div>
          </div>

          <div class="popup__actions">
            <div class="popup__tiles">
            <v-btn stacked color="primary" :variant="tone('screenshot', true)" prepend-icon="mdi-camera-outline" :disabled="!webPage || !ready" :loading="busy === 'capture.screenshot'" data-testid="action-screenshot" @click="start('capture.screenshot')">{{ t('popup.screenshot') }}</v-btn>
            <v-btn stacked color="primary" :variant="tone('region')" prepend-icon="mdi-selection-drag" :disabled="!webPage || !ready" :loading="busy === 'capture.region'" data-testid="action-region" @click="start('capture.region')">{{ t('popup.region') }}</v-btn>
            <v-btn stacked color="primary" :variant="tone('fullPage')" prepend-icon="mdi-arrow-expand-vertical" :disabled="!webPage || !ready" :loading="busy === 'capture.fullPage'" data-testid="action-fullpage" @click="start('capture.fullPage')">{{ t('popup.fullPage') }}<span class="popup__cap">{{ t('popup.beta') }}</span></v-btn>
            <v-btn v-if="clip" stacked color="error" prepend-icon="mdi-stop" :loading="busy === 'stop'" data-testid="action-stop" @click="stopRecording">{{ t('popup.stopRecording') }}</v-btn>
            <v-btn v-else-if="videoAllowed && !bufferHere" stacked color="primary" :variant="tone('video')" prepend-icon="mdi-video-outline" :disabled="!webPage || !ready" :loading="busy === 'record'" data-testid="action-record" :title="t('popup.recordHint', { s: maxSeconds })" @click="record">{{ t('popup.record') }}<span class="popup__cap">{{ t('popup.recordMax', { s: maxSeconds }) }}</span></v-btn>
            <v-btn v-else stacked variant="tonal" prepend-icon="mdi-video-off-outline" disabled data-testid="action-record-off">{{ t('popup.record') }}<span class="popup__cap">{{ t(production ? 'popup.error.production' : 'popup.recordOff') }}</span></v-btn>
            </div>
            <template v-if="bufferHere">
              <v-btn class="popup__wide" color="error" prepend-icon="mdi-content-save-outline" :loading="busy === 'buffer.save'" data-testid="action-buffer-save" @click="saveBuffer">{{ t('popup.buffer.save') }}</v-btn>
              <v-btn class="popup__wide" variant="tonal" prepend-icon="mdi-stop" :loading="busy === 'buffer.stop'" data-testid="action-buffer-stop" @click="stopBuffer">{{ t('popup.buffer.stop') }}</v-btn>
            </template>
            <v-btn v-if="bufferAllowed && !buffer && !clip" class="popup__wide" color="primary" :variant="tone('buffer')" prepend-icon="mdi-history" :disabled="!webPage || !ready" :loading="busy === 'buffer.arm'" data-testid="action-buffer-arm" @click="armBuffer">{{ t('popup.buffer.arm') }}</v-btn>
            <v-btn class="popup__wide" variant="tonal" prepend-icon="mdi-record-rec" :disabled="!webPage || capture?.state === 'armed'" :loading="busy === 'arm'" data-testid="action-arm" @click="arm">{{ t('popup.arm') }}</v-btn>
            <v-btn v-if="!adding" class="popup__wide" variant="text" prepend-icon="mdi-text" :disabled="!ready" :loading="busy === 'capture.textOnly'" data-testid="action-text" @click="start('capture.textOnly')">{{ t('popup.textOnly') }}</v-btn>
          </div>

          <div v-if="offerGrant" class="popup__section popup__site" data-testid="popup-site">
            <v-icon icon="mdi-shield-alert-outline" size="18" color="warning" />
            <div class="popup__site-text">
              <div class="text-body-2" data-testid="popup-site-name">{{ t('popup.site.notGranted', { site }) }}</div>
              <div class="text-caption">{{ t('popup.site.hint') }}</div>
            </div>
            <v-btn size="small" variant="tonal" color="primary" data-testid="popup-site-grant" @click="grantSite">{{ t('popup.site.grant') }}</v-btn>
          </div>

          <div class="popup__section">
            <v-switch v-model="attach.console" :label="t('popup.attachConsole')" hide-details density="compact" data-testid="popup-attach-console" />
            <v-switch v-model="attach.network" :label="t('popup.attachNetwork')" hide-details density="compact" data-testid="popup-attach-network" />
          </div>
          <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mx-3 mb-2" data-testid="popup-error">{{ error }}</v-alert>
          <div class="popup__foot">
            <v-btn variant="text" size="small" prepend-icon="mdi-folder-outline" data-testid="popup-saved" @click="openSaved">{{ t('popup.local.saved') }}<v-badge v-if="savedCount" :content="savedCount" inline color="primary" /></v-btn>
            <v-spacer />
            <v-btn variant="text" size="small" prepend-icon="mdi-cog-outline" data-testid="popup-options" @click="openOptions">{{ t('popup.settings') }}</v-btn>
          </div>
        </template>
      </div>
    </v-main>
  </v-app>
</template>

<style scoped>
.popup { width: 360px; }
.popup__head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.popup__name { font-weight: 600; }
.popup__section { padding: 8px 12px; }
.popup__profile { display: flex; align-items: center; gap: 6px; }
.popup__dot { width: 10px; height: 10px; border-radius: 50%; }
.popup__actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; padding: 8px 12px; }
/* The four tiles: two columns, every row as tall as the tallest tile (a wrapped Thai label or a note). */
.popup__tiles { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); grid-auto-rows: 1fr; gap: 8px; }
.popup__wide { grid-column: 1 / -1; }
.popup__target :deep(.v-field__input) { min-width: 0; flex-wrap: nowrap; }
.popup__ellipsis { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.popup__wrap :deep(.v-list-item-title) { white-space: normal; overflow-wrap: anywhere; }
/* Icon-over-label tiles: Thai and English labels wrap inside the tile, every tile the same height. */
.popup__actions :deep(.v-btn--stacked) { height: auto; min-height: 68px; padding: 6px 8px; text-transform: none; letter-spacing: normal; }
.popup__actions :deep(.v-btn--stacked .v-btn__content) { flex-direction: column; white-space: normal; text-align: center; line-height: 1.25; min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.popup__actions :deep(.popup__wide) { height: auto; min-height: 40px; text-transform: none; letter-spacing: normal; }
.popup__actions :deep(.popup__wide .v-btn__content) { white-space: normal; line-height: 1.25; }
.popup__cap { display: block; font-size: 0.72rem; font-weight: 400; opacity: 0.75; }
.popup__mode { display: flex; gap: 10px; align-items: flex-start; width: 100%; text-align: left; padding: 10px 12px; margin-bottom: 8px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; background: rgb(var(--v-theme-surface)); cursor: pointer; font: inherit; color: inherit; }
.popup__mode:hover, .popup__mode:focus-visible { border-color: rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), 0.04); outline: none; }
.popup__local { display: flex; gap: 6px; align-items: flex-start; color: rgba(var(--v-theme-on-surface), 0.72); padding-top: 0; }
.popup__site { display: flex; gap: 8px; align-items: center; }
.popup__site-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.popup__foot { display: flex; justify-content: flex-end; padding: 4px 8px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
</style>
