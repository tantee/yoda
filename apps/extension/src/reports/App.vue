<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { saveLocale, type Locale } from '../i18n'
import { canShareFiles, downloadBlob, mappingFor, projectsOf, reopenInEditor, sendMany, sendSaved } from '../local/actions'
import { deleteAllDrafts } from '../drafts/db'
import { createGitlabIssue, gitlabSettings, type GitlabSettings } from '../local/gitlab'
import { gitlabNewIssueUrl, lineShareUrl, lineText, logEntries, parseGitlabProject, reportMarkdown, zipName, zipReport, type Lang } from '../local/package'
import { deleteAllReports, deleteReport, getReport, listReports, nearlyFull, reportBytes, storageUse, type SavedFile, type SavedReport } from '../local/reports'
import { profiles as loadProfiles, type Profile } from '../sw/store'
import { holdingForReload, onBeforeReload, reloadHold } from '../update/check'

/**
 * รายงานที่บันทึกไว้ (src/reports/index.html?id=<report>): the reports saved in standalone mode, each with what goes
 * (files can be unticked), and its exports: a .zip, GitLab (copy, open a new issue, or create it with a token),
 * LINE (copy, share link, files), and Yoda once the extension is connected again. Nothing leaves the browser
 * until the tester picks one of them.
 */
const { t, locale } = useI18n()
const lang = computed<Lang>(() => (locale.value === 'en' ? 'en' : 'th'))
const list = shallowRef<SavedReport[]>([])
const selectedId = ref<string | null>(new URLSearchParams(location.search).get('id'))
const current = computed(() => list.value.find((r) => r.id === selectedId.value) ?? null)
const loaded = ref(false)
const usage = ref<{ usage: number; quota: number } | null>(null)
const gitlab = ref<GitlabSettings>({ projectUrl: '', token: '' })
const project = computed(() => parseGitlabProject(gitlab.value.projectUrl))
const shareFiles = canShareFiles()
const busy = ref('')
const toast = ref('')
const error = ref('')
const confirmDelete = ref<'one' | 'all' | null>(null)
const tokenWarn = ref(false)

/** Files left out, by file id (ids are unique, so this is per report): every export, share and send honours it. */
const excluded = ref<Record<string, boolean>>({})
const included = (f: SavedFile) => !excluded.value[f.id]
const chosenFiles = computed(() => current.value?.files.filter(included) ?? [])
const entries = ref<Record<string, number>>({})

const previews = new Map<string, string>()
function preview(f: SavedFile): string {
  let u = previews.get(f.id)
  if (!u) {
    u = URL.createObjectURL(f.blob)
    previews.set(f.id, u)
  }
  return u
}
onBeforeUnmount(() => previews.forEach((u) => URL.revokeObjectURL(u)))

async function load() {
  // The Yodas first: the selected report's project mapping needs them.
  profiles.value = (await loadProfiles()).filter((p) => !p.needsReconnect)
  gitlab.value = await gitlabSettings()
  usage.value = await storageUse()
  list.value = await listReports()
  if (!current.value) selectedId.value = list.value[0]?.id ?? null
  loaded.value = true
}

watch(
  current,
  async (r) => {
    entries.value = r ? await logEntries(r) : {}
    if (r) history.replaceState(null, '', `?id=${r.id}`)
    void loadTarget()
  },
  { immediate: false },
)

const size = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)
const date = (ms: number) => new Intl.DateTimeFormat(lang.value === 'th' ? 'th-TH' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms))
const host = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}
const SEV_COLOUR: Record<string, string> = { blocker: 'error', critical: 'error', major: 'warning', minor: 'info', trivial: 'default' }
const fileLabel = (f: SavedFile) => t(`local.role.${f.role}`)
const isImage = (f: SavedFile) => f.type.startsWith('image/')
const isVideo = (f: SavedFile) => f.type.startsWith('video/')

function flash(message: string) {
  toast.value = message
}
/** The popup is about to reload the extension for an update: sending, saving and sharing wait (update/check.ts). */
const reloadHolder = reloadHold()
const reloading = reloadHolder.reloading
async function run(key: string, fn: () => Promise<void>) {
  if (reloading.value || busy.value) return
  busy.value = key
  error.value = ''
  try {
    await fn()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = ''
  }
}

// --- Exports --------------------------------------------------------------------------------------------------

function downloadZip() {
  const r = current.value
  if (!r) return
  void run('zip', async () => {
    const data = await zipReport(r, lang.value, included)
    downloadBlob(new Blob([data as Uint8Array<ArrayBuffer>], { type: 'application/zip' }), zipName(r))
    flash(t('local.done.zip'))
  })
}

const markdown = () => reportMarkdown(current.value!, lang.value, { include: included, entries: entries.value })

function copyGitlab() {
  if (!current.value) return
  const text = `${current.value.title}\n\n${markdown()}\n\n> ${t('local.gitlab.dragHint')}`
  void run('gitlab.copy', async () => {
    await navigator.clipboard.writeText(text)
    flash(t('local.done.copied'))
  })
}

function openGitlabIssue() {
  const r = current.value
  if (!r || !project.value) return
  const description = `${markdown()}\n\n> ${t('local.gitlab.dragHint')}`
  window.open(gitlabNewIssueUrl(project.value, r.title, description), '_blank', 'noopener')
  flash(t('local.done.gitlabOpened'))
}

function createGitlab() {
  const r = current.value
  const p = project.value
  if (!r || !p || !gitlab.value.token || reloading.value || busy.value) return
  busy.value = 'gitlab.api'
  error.value = ''
  // The GitLab origin is asked for from this click, before anything is awaited.
  void chrome.permissions
    .request({ origins: [`${p.origin}/*`] })
    .catch(() => false)
    .then(async (granted) => {
      if (!granted) {
        busy.value = ''
        error.value = t('local.gitlab.permission')
        return
      }
      const res = await createGitlabIssue(p, gitlab.value.token, { title: r.title, description: (links) => reportMarkdown(r, lang.value, { include: included, links, entries: entries.value }) }, chosenFiles.value)
      busy.value = ''
      if (res.ok) {
        flash(t('local.done.gitlabCreated'))
        window.open(res.url, '_blank', 'noopener')
      } else error.value = t(`local.gitlab.error.${res.error}`)
    })
}

const line = () => lineText(current.value!, lang.value, { include: included })

function copyLine() {
  void run('line.copy', async () => {
    await navigator.clipboard.writeText(line())
    flash(t('local.done.copied'))
  })
}

function shareLine() {
  window.open(lineShareUrl(line()), '_blank', 'noopener')
}

function saveMedia() {
  for (const f of chosenFiles.value.filter((x) => isImage(x) || isVideo(x))) downloadBlob(f.blob, f.name)
  flash(t('local.done.saved'))
}

function shareMedia() {
  const files = chosenFiles.value.filter((x) => isImage(x) || isVideo(x)).map((f) => new File([f.blob], f.name, { type: f.type }))
  if (!files.length) return
  // From this click (Web Share needs the user activation).
  void navigator.share({ files, text: line() }).catch((e: unknown) => {
    if (!(e instanceof DOMException && e.name === 'AbortError')) error.value = t('local.line.shareFailed')
  })
}

function editImages() {
  const r = current.value
  if (!r) return
  void run('edit', async () => {
    const id = await reopenInEditor(r)
    location.href = chrome.runtime.getURL(`src/editor/index.html?draft=${id}`)
  })
}

// --- Yoda (later sync) ------------------------------------------------------------------------------------------

const profiles = ref<Profile[]>([])
const target = ref<{ profileId: string | null; projectId: string | null }>({ profileId: null, projectId: null })
const projects = ref<{ id: string; name: string }[] | null>(null)
const productionNow = ref(false)
/** Reports ticked in the list, for sending several at once. */
const ticked = ref<Record<string, boolean>>({})
const tickedIds = computed(() => list.value.filter((r) => ticked.value[r.id] && !r.sent).map((r) => r.id))

async function loadTarget() {
  const r = current.value
  if (!r || !profiles.value.length) return
  const m = await mappingFor(r.page.url)
  productionNow.value = m.production
  const profileId = profiles.value.find((p) => p.id === m.profileId)?.id ?? profiles.value.find((p) => p.isDefault)?.id ?? profiles.value[0]!.id
  target.value = { profileId, projectId: m.profileId === profileId ? m.projectId : null }
  await loadProjects()
}
async function loadProjects() {
  projects.value = target.value.profileId ? await projectsOf(target.value.profileId) : null
  if (projects.value && !projects.value.some((p) => p.id === target.value.projectId)) target.value.projectId = projects.value[0]?.id ?? null
}

function sendErrorText(e: string): string {
  return ['reconnect', 'network', 'rate_limited', 'too_large'].includes(e) ? t(`local.yoda.error.${e}`) : t('local.yoda.error.other')
}

function sendOne() {
  const r = current.value
  const { profileId, projectId } = target.value
  if (!r || !profileId || !projectId) return
  void run('yoda.one', async () => {
    const res = await sendSaved(r, { profileId, projectId }, { include: included })
    if (!res.ok) throw new Error(sendErrorText(res.error))
    list.value = await listReports()
    flash(t('local.done.sentYoda'))
  })
}

/** Each ticked report goes to the Yoda and project its own page maps to, with its own ticks; unmapped ones are skipped. */
function sendTicked() {
  void run('yoda.bulk', async () => {
    const reports = (await Promise.all(tickedIds.value.map((id) => getReport(id)))).filter((r): r is SavedReport => !!r)
    const res = await sendMany(reports, { connected: profiles.value.map((p) => p.id), include: included })
    ticked.value = {}
    list.value = await listReports()
    flash(t('local.done.sentBulk', { n: res.sent.length }))
    const problems = [
      ...(res.skipped.length ? [t('local.yoda.skipped', { list: res.skipped.join(', ') })] : []),
      ...(res.failed.length ? [t('local.yoda.failedSome', { list: res.failed.join(', ') })] : []),
    ]
    if (problems.length) throw new Error(problems.join(' '))
  })
}

// --- Delete -----------------------------------------------------------------------------------------------------

async function doDelete() {
  if (confirmDelete.value === 'all') {
    await deleteAllReports()
    // Captures never saved (an editor closed without saving) go too.
    await deleteAllDrafts()
  }
  else if (current.value) await deleteReport(current.value.id)
  confirmDelete.value = null
  selectedId.value = null
  await load()
}

async function switchLocale(value: string) {
  const l: Locale = value === 'en' ? 'en' : 'th'
  locale.value = l
  await saveLocale(l)
}

function openOptions() {
  void chrome.runtime.openOptionsPage()
}

onMounted(load)
// The popup's update reload waits while a saved report is being sent or shared from here.
onBeforeUnmount(onBeforeReload(holdingForReload(async () => ({ draftId: null, sending: busy.value !== '' }), reloadHolder)))
onBeforeUnmount(reloadHolder.stop)
</script>

<template>
  <v-app>
    <v-main>
      <div class="reports" data-testid="reports">
        <header class="reports__top">
          <img src="/icons/32.png" width="24" height="24" alt="" />
          <div>
            <div class="font-weight-bold">{{ t('local.listTitle') }}</div>
            <div class="text-caption text-medium-emphasis">{{ t('local.listHint') }}</div>
          </div>
          <v-spacer />
          <span v-if="usage" class="text-caption text-medium-emphasis mr-2" data-testid="reports-usage">{{ t('local.usage', { used: size(usage.usage), quota: size(usage.quota) }) }}</span>
          <v-btn variant="text" size="small" prepend-icon="mdi-cog-outline" @click="openOptions">{{ t('popup.settings') }}</v-btn>
          <v-btn-toggle :model-value="locale" density="compact" mandatory variant="outlined" @update:model-value="switchLocale">
            <v-btn value="th" size="small" data-testid="lang-th">ไทย</v-btn>
            <v-btn value="en" size="small" data-testid="lang-en">EN</v-btn>
          </v-btn-toggle>
        </header>
        <v-alert v-if="nearlyFull(usage)" type="warning" variant="tonal" density="compact" class="ma-3" data-testid="reports-full">{{ t('local.nearlyFull') }}</v-alert>

        <div v-if="loaded && !list.length" class="reports__empty" data-testid="reports-empty">
          <v-icon icon="mdi-tray-remove" size="48" color="medium-emphasis" />
          <p class="text-body-1 mt-2">{{ t('local.empty') }}</p>
          <p class="text-body-2 text-medium-emphasis">{{ t('local.emptyHint') }}</p>
        </div>

        <div v-else-if="loaded" class="reports__body">
          <aside class="reports__list" data-testid="reports-list">
            <div class="reports__listhead">
              <span class="text-caption text-medium-emphasis">{{ t('local.count', { n: list.length }) }}</span>
              <v-spacer />
              <v-btn variant="text" size="small" color="error" prepend-icon="mdi-delete-sweep-outline" data-testid="reports-delete-all" @click="confirmDelete = 'all'">{{ t('local.deleteAll') }}</v-btn>
            </div>
            <div
              v-for="r in list"
              :key="r.id"
              class="reports__item"
              :class="{ 'reports__item--on': r.id === selectedId }"
              data-testid="reports-item"
              role="button"
              tabindex="0"
              @click="selectedId = r.id"
              @keydown.enter="selectedId = r.id"
            >
              <v-checkbox-btn v-if="profiles.length && !r.sent" v-model="ticked[r.id]" class="reports__check" density="compact" :aria-label="t('local.tick')" data-testid="reports-tick" @click.stop />
              <div class="reports__itemtext">
                <div class="reports__itemtitle">{{ r.title }}</div>
                <div class="text-caption text-medium-emphasis">{{ host(r.page.url) }} · {{ date(r.savedAt) }}</div>
              </div>
              <div class="reports__chips">
                <v-chip size="x-small" :color="SEV_COLOUR[r.severity]" variant="tonal">{{ t(`report.sev.${r.severity}`) }}</v-chip>
                <v-chip v-if="r.sent" size="x-small" color="success" variant="tonal" prepend-icon="mdi-check" data-testid="reports-sent-chip">{{ t('local.sentChip') }}</v-chip>
              </div>
            </div>
            <div v-if="profiles.length && tickedIds.length" class="reports__bulk" data-testid="reports-bulk">
              <v-btn block color="primary" prepend-icon="mdi-cloud-upload-outline" :loading="busy === 'yoda.bulk'" :disabled="reloading" data-testid="reports-send-ticked" @click="sendTicked">{{ t('local.yoda.sendTicked', { n: tickedIds.length }) }}</v-btn>
              <p class="text-caption text-medium-emphasis mt-1">{{ t('local.yoda.bulkHint') }}</p>
            </div>
          </aside>

          <section v-if="current" class="reports__detail" data-testid="report-detail">
            <div class="reports__titlebar">
              <h1 class="text-h6" data-testid="report-detail-title">{{ current.title }}</h1>
              <v-spacer />
              <v-btn variant="text" prepend-icon="mdi-image-edit-outline" :loading="busy === 'edit'" :disabled="!!current.sent || reloading" data-testid="report-edit" @click="editImages">{{ t('local.edit') }}</v-btn>
              <v-btn variant="text" color="error" prepend-icon="mdi-delete-outline" data-testid="report-delete" @click="confirmDelete = 'one'">{{ t('common.remove') }}</v-btn>
            </div>
            <div class="text-caption text-medium-emphasis mb-3">
              {{ t(`report.sev.${current.severity}`) }} · {{ t(`report.kind.${current.kind}`) }} · {{ date(current.capturedAt) }}
              <template v-if="current.sent"> · <a :href="current.sent.url" target="_blank" rel="noopener" data-testid="report-sent-link">{{ t('local.sentTo', { title: current.sent.title }) }}</a></template>
            </div>
            <v-alert v-if="current.production || productionNow" type="error" variant="tonal" density="compact" class="mb-3" data-testid="report-production">{{ t('local.production') }}</v-alert>

            <div class="reports__grid">
              <div>
                <v-card variant="outlined" class="pa-4 mb-4">
                  <div class="reports__field"><span>{{ t('report.steps') }}</span>
                    <ol v-if="current.steps.length"><li v-for="(s, i) in current.steps" :key="i">{{ s }}</li></ol><span v-else>-</span>
                  </div>
                  <div class="reports__field"><span>{{ t('report.expected') }}</span><p>{{ current.expected || '-' }}</p></div>
                  <div class="reports__field"><span>{{ t('report.actual') }}</span><p>{{ current.actual || '-' }}</p></div>
                  <div v-if="current.description" class="reports__field"><span>{{ t('report.description') }}</span><p>{{ current.description }}</p></div>
                  <v-divider class="my-3" />
                  <dl class="reports__env" data-testid="report-env">
                    <dt>{{ t('local.page') }}</dt><dd class="reports__url">{{ current.page.url }}</dd>
                    <dt>{{ t('local.pageTitle') }}</dt><dd>{{ current.page.title || '-' }}</dd>
                    <dt>{{ t('local.browser') }}</dt><dd>{{ current.client.browser }} {{ current.client.browserVersion }} · {{ current.client.os }} {{ current.client.osVersion }}</dd>
                    <dt>{{ t('local.screen') }}</dt><dd>{{ current.client.viewport.w }}×{{ current.client.viewport.h }} @{{ current.client.viewport.dpr }}x</dd>
                    <dt>{{ t('local.extension') }}</dt><dd>{{ current.client.extensionVersion }}</dd>
                    <template v-if="current.build"><dt>{{ t('report.build') }}</dt><dd>{{ [current.build.repo, current.build.branch, current.build.commit].filter(Boolean).join(' · ') }}</dd></template>
                  </dl>
                </v-card>

                <h2 class="text-subtitle-1 font-weight-bold mb-1">{{ t('local.included') }}</h2>
                <p class="text-caption text-medium-emphasis mb-2">{{ t('local.includedHint') }}</p>
                <div v-for="f in current.files" :key="f.id" class="reports__file" :data-testid="`report-file-${f.role}`">
                  <v-checkbox-btn class="reports__check" :model-value="included(f)" density="compact" :data-testid="`report-include-${f.name}`" @update:model-value="(v: boolean) => (excluded[f.id] = !v)" />
                  <img v-if="isImage(f)" :src="preview(f)" class="reports__thumb" alt="" />
                  <v-icon v-else :icon="isVideo(f) ? 'mdi-filmstrip' : 'mdi-code-json'" size="28" class="reports__thumbicon" />
                  <div class="reports__filetext">
                    <div class="text-body-2">{{ fileLabel(f) }} <span class="text-medium-emphasis">· {{ f.name }}</span></div>
                    <div class="text-caption text-medium-emphasis">{{ size(f.blob.size) }}<template v-if="entries[f.id] !== undefined"> · {{ t('review.entries', { n: entries[f.id] }) }} · {{ t('local.redacted') }}</template></div>
                  </div>
                </div>
                <p v-if="!current.files.length" class="text-caption text-medium-emphasis">{{ t('local.noFiles') }}</p>
                <div class="text-caption text-medium-emphasis mt-2">{{ t('local.totalSize', { s: size(reportBytes(current)) }) }}</div>
              </div>

              <div>
                <v-alert type="warning" variant="tonal" density="compact" class="mb-3" icon="mdi-test-tube" data-testid="export-mock">{{ t('local.exportReminder') }}</v-alert>

                <v-card variant="outlined" class="pa-4 mb-3" data-testid="export-file">
                  <div class="reports__cardhead"><v-icon icon="mdi-folder-zip-outline" /> {{ t('local.zip.title') }}</div>
                  <p class="text-caption text-medium-emphasis mb-2">{{ t('local.zip.hint') }}</p>
                  <v-btn color="primary" prepend-icon="mdi-download" :loading="busy === 'zip'" :disabled="reloading" data-testid="export-zip" @click="downloadZip">{{ t('local.zip.download') }}</v-btn>
                </v-card>

                <v-card variant="outlined" class="pa-4 mb-3" data-testid="export-gitlab">
                  <div class="reports__cardhead"><v-icon icon="mdi-gitlab" /> GitLab</div>
                  <p class="text-caption text-medium-emphasis mb-2">{{ project ? t('local.gitlab.to', { p: project.path }) : t('local.gitlab.noProject') }}</p>
                  <div class="reports__buttons">
                    <v-btn variant="tonal" prepend-icon="mdi-content-copy" :loading="busy === 'gitlab.copy'" data-testid="export-gitlab-copy" @click="copyGitlab">{{ t('local.gitlab.copy') }}</v-btn>
                    <v-btn variant="tonal" prepend-icon="mdi-open-in-new" :disabled="!project" data-testid="export-gitlab-open" @click="openGitlabIssue">{{ t('local.gitlab.open') }}</v-btn>
                    <v-btn v-if="project && gitlab.token" color="primary" variant="flat" prepend-icon="mdi-api" :loading="busy === 'gitlab.api'" :disabled="reloading" data-testid="export-gitlab-api" @click="tokenWarn = true">{{ t('local.gitlab.create') }}</v-btn>
                  </div>
                  <p class="text-caption text-medium-emphasis mt-2">{{ t('local.gitlab.dragHint') }}</p>
                  <v-btn v-if="!project" variant="text" size="small" class="mt-1" data-testid="export-gitlab-setup" @click="openOptions">{{ t('local.gitlab.setup') }}</v-btn>
                </v-card>

                <v-card variant="outlined" class="pa-4 mb-3" data-testid="export-line">
                  <div class="reports__cardhead"><v-icon icon="mdi-chat-outline" color="success" /> LINE</div>
                  <p class="text-caption text-medium-emphasis mb-2">{{ t('local.line.hint') }}</p>
                  <div class="reports__buttons">
                    <v-btn variant="tonal" prepend-icon="mdi-content-copy" :loading="busy === 'line.copy'" data-testid="export-line-copy" @click="copyLine">{{ t('local.line.copy') }}</v-btn>
                    <v-btn variant="tonal" prepend-icon="mdi-share-variant-outline" data-testid="export-line-share" @click="shareLine">{{ t('local.line.share') }}</v-btn>
                    <v-btn variant="tonal" prepend-icon="mdi-image-multiple-outline" :disabled="!chosenFiles.some((f) => isImage(f) || isVideo(f))" data-testid="export-line-media" @click="saveMedia">{{ t('local.line.saveMedia') }}</v-btn>
                    <v-btn v-if="shareFiles" color="success" variant="flat" prepend-icon="mdi-share" :disabled="!chosenFiles.some((f) => isImage(f) || isVideo(f))" data-testid="export-line-files" @click="shareMedia">{{ t('local.line.shareFiles') }}</v-btn>
                  </div>
                  <details class="mt-2">
                    <summary class="text-caption">{{ t('local.line.preview') }}</summary>
                    <pre class="reports__pre" data-testid="export-line-text">{{ line() }}</pre>
                  </details>
                </v-card>

                <v-card variant="outlined" class="pa-4 mb-3" data-testid="export-yoda">
                  <div class="reports__cardhead"><img src="/icons/16.png" width="16" height="16" alt="" /> Yoda</div>
                  <template v-if="current.sent">
                    <p class="text-body-2">{{ t('local.yoda.already') }}</p>
                  </template>
                  <template v-else-if="profiles.length">
                    <p class="text-caption text-medium-emphasis mb-2">{{ t('local.yoda.hint') }}</p>
                    <v-select v-if="profiles.length > 1" v-model="target.profileId" :items="profiles" item-title="name" item-value="id" :label="t('popup.yoda')" density="compact" class="mb-2" hide-details @update:model-value="loadProjects" />
                    <v-select v-model="target.projectId" :items="projects ?? []" item-title="name" item-value="id" :label="t('report.project')" density="compact" class="mb-2" hide-details :disabled="!projects" data-testid="export-yoda-project" />
                    <p v-if="projects === null" class="text-caption text-error mb-2">{{ t('local.yoda.unreachable') }}</p>
                    <v-btn color="primary" prepend-icon="mdi-cloud-upload-outline" :disabled="!target.projectId || reloading" :loading="busy === 'yoda.one'" data-testid="export-yoda-send" @click="sendOne">{{ t('local.yoda.send') }}</v-btn>
                  </template>
                  <template v-else>
                    <p class="text-caption text-medium-emphasis mb-2">{{ t('local.yoda.notConnected') }}</p>
                    <v-btn variant="tonal" size="small" @click="openOptions">{{ t('connect.submit') }}</v-btn>
                  </template>
                </v-card>
                <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="reports-error">{{ error }}</v-alert>
              </div>
            </div>
          </section>
        </div>

        <v-dialog :model-value="!!confirmDelete" max-width="440" @update:model-value="(v: boolean) => !v && (confirmDelete = null)">
          <v-card>
            <v-card-title class="text-subtitle-1">{{ confirmDelete === 'all' ? t('local.deleteAllTitle') : t('local.deleteTitle') }}</v-card-title>
            <v-card-text>{{ confirmDelete === 'all' ? t('local.deleteAllText', { n: list.length }) : t('local.deleteText') }}</v-card-text>
            <v-card-actions class="justify-end">
              <v-btn variant="text" @click="confirmDelete = null">{{ t('common.cancel') }}</v-btn>
              <v-btn color="error" variant="flat" data-testid="reports-delete-confirm" @click="doDelete">{{ t('common.remove') }}</v-btn>
            </v-card-actions>
          </v-card>
        </v-dialog>

        <v-dialog v-model="tokenWarn" max-width="480">
          <v-card>
            <v-card-title class="text-subtitle-1">{{ t('local.gitlab.createTitle') }}</v-card-title>
            <v-card-text>{{ t('local.gitlab.createText', { p: project?.webUrl ?? '', n: chosenFiles.length }) }}</v-card-text>
            <v-card-actions class="justify-end">
              <v-btn variant="text" @click="tokenWarn = false">{{ t('common.cancel') }}</v-btn>
              <v-btn color="primary" variant="flat" :disabled="reloading" data-testid="export-gitlab-api-confirm" @click="tokenWarn = false; createGitlab()">{{ t('local.gitlab.create') }}</v-btn>
            </v-card-actions>
          </v-card>
        </v-dialog>
        <v-snackbar :model-value="!!toast" :timeout="2500" data-testid="reports-toast" @update:model-value="(v: boolean) => !v && (toast = '')">{{ toast }}</v-snackbar>
      </div>
    </v-main>
  </v-app>
</template>

<style scoped>
.reports { min-height: 100vh; background: rgb(var(--v-theme-surface-light)); }
.reports__top { display: flex; align-items: center; gap: 12px; padding: 10px 16px; background: rgb(var(--v-theme-surface)); border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.reports__empty { text-align: center; padding: 80px 16px; }
.reports__body { display: grid; grid-template-columns: 340px minmax(0, 1fr); min-height: calc(100vh - 57px); }
.reports__list { background: rgb(var(--v-theme-surface)); border-right: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); overflow: auto; }
.reports__listhead { display: flex; align-items: center; padding: 6px 8px 6px 16px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.reports__item { display: flex; align-items: center; gap: 6px; padding: 10px 12px; cursor: pointer; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.reports__item:hover, .reports__item:focus-visible { background: rgba(var(--v-theme-primary), 0.04); outline: none; }
.reports__item--on { background: rgba(var(--v-theme-primary), 0.08); box-shadow: inset 3px 0 0 rgb(var(--v-theme-primary)); }
.reports__itemtext { flex: 1; min-width: 0; }
.reports__itemtitle { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.reports__chips { display: flex; flex-direction: column; gap: 4px; align-items: flex-end; }
.reports__bulk { padding: 12px; position: sticky; bottom: 0; background: rgb(var(--v-theme-surface)); border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.reports__detail { padding: 16px 24px 48px; max-width: 1280px; }
.reports__titlebar { display: flex; align-items: center; gap: 4px; }
.reports__grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 20px; align-items: start; }
.reports__field { margin-bottom: 10px; }
.reports__field > span { display: block; font-size: 12px; color: rgba(var(--v-theme-on-surface), 0.64); }
.reports__field p, .reports__field ol { white-space: pre-wrap; margin: 0; }
.reports__field ol { padding-left: 20px; }
.reports__env { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; font-size: 13px; }
.reports__env dt { color: rgba(var(--v-theme-on-surface), 0.64); }
.reports__url { overflow-wrap: anywhere; }
.reports__file { display: flex; align-items: center; gap: 10px; padding: 6px 0; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.reports__check { flex: 0 0 auto; }
.reports__thumb { width: 72px; height: 48px; object-fit: cover; border-radius: 4px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.reports__thumbicon { width: 72px; }
.reports__filetext { flex: 1; min-width: 0; }
.reports__cardhead { display: flex; align-items: center; gap: 8px; font-weight: 600; margin-bottom: 4px; }
.reports__buttons { display: flex; flex-wrap: wrap; gap: 8px; }
.reports__pre { white-space: pre-wrap; font-family: inherit; font-size: 12px; background: rgb(var(--v-theme-surface-light)); padding: 8px; border-radius: 6px; margin-top: 6px; }
@media (max-width: 1100px) {
  .reports__grid { grid-template-columns: 1fr; }
}
@media (max-width: 760px) {
  .reports__body { grid-template-columns: 1fr; }
}
</style>
