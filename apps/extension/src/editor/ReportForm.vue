<script setup lang="ts">
import { DEFECT_LIMITS, DefectSeverity, ExtensionSession, defectLimitProblem, isMediaRole, severityPriority, type AttachmentRole, type DefectReportCreated } from '@yoda/shared'
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { detectBuild } from '../capture/build'
import { anyPending, captureFiles, capturePending, deleteDraft, isImageKind, isVideoKind, type Draft } from '../drafts/db'
import { buildReport, type ReportForm } from '../report/build-report'
import type { PreparedImage } from '../report/outgoing'
import type { Limits } from './prepare'
import { defaultDeps, sendReport } from '../report/send'
import { onConnectClick } from '../connect/connect'
import { getProfile, type Profile } from '../sw/store'
import { defaultIncludeQuery, savedFromDraft } from '../local/package'
import { getReport, putReport, StorageFullError } from '../local/reports'
import ReviewPanel, { type ReviewFile } from './ReviewPanel.vue'

/**
 * The report beside the screenshots and videos: what happened, where, the build, the check before sending (each
 * capture and log ticked or not, the space left), and Send. `prepare` flattens and fits the images that go.
 */
type Prepare = (o: { attach: { console: boolean; network: boolean }; limits: Pick<Limits, 'maxReportBytes' | 'compressImageAbove' | 'perRole'> }) => Promise<Record<string, PreparedImage>>
/** `reloading`: the popup is about to reload the extension for an update (update/check.ts), so nothing starts. */
const props = defineProps<{ draft: Draft; prepare: Prepare; save?: () => Promise<void>; reloading?: boolean }>()
const emit = defineEmits<{ sent: [DefectReportCreated]; saved: [string]; select: [string] }>()
const { t } = useI18n()

const profile = ref<Profile | null>(null)
const session = ref<ExtensionSession | null>(null)
const loadError = ref('')
const sending = ref(false)
const error = ref('')
const reconnect = ref(false)
const created = ref<DefectReportCreated | null>(null)
/** Standalone mode (no Yoda): the report is saved in this browser, then exported or shared from the saved list. */
const standalone = computed(() => !props.draft.profileId)
const saving = ref(false)
/** The popup's update reload waits while a send or a save to this browser runs (update/check.ts): read now, not on a later tick. */
function isBusy(): boolean {
  return sending.value || saving.value
}
defineExpose({ isBusy })

const detected = computed(() => (props.draft.metadata ? detectBuild({ ...props.draft.metadata.buildSources, gitlab: null }) : null))
const saved = (props.draft.form ?? {}) as Partial<ReportForm>
const form = ref<ReportForm>({
  projectId: saved.projectId ?? '',
  kind: saved.kind ?? 'defect',
  title: saved.title ?? '',
  severity: saved.severity ?? 'major',
  description: saved.description ?? '',
  steps: saved.steps?.length ? saved.steps : ['', '', ''],
  expected: saved.expected ?? '',
  actual: saved.actual ?? '',
  includeQuery: saved.includeQuery ?? defaultIncludeQuery(props.draft),
  // Only the logs here: each screenshot and video has its own tick (1.38; a 1.37 draft's other keys are dropped).
  attach: { console: saved.attach?.console ?? true, network: saved.attach?.network ?? true },
  confirmedNoPatientData: false,
  textMayContainPatientData: saved.textMayContainPatientData ?? false,
  build: saved.build ?? null,
  testingWorkItemId: saved.testingWorkItemId ?? '',
  blocksRelease: saved.blocksRelease ?? false,
})
// The confirmation is never restored: it is ticked for this send, after looking at what goes.
watch(form, (f) => (props.draft.form = { ...f, confirmedNoPatientData: false }), { deep: true })

const project = computed(() => session.value?.projects.find((p) => p.id === form.value.projectId) ?? null)
// Set by the worker from the mapping rules when a capture is taken (a production site: no video).
const production = computed(() => props.draft.production === true)
// A capture from a production page joined the report: the logs go only when the tester turns them on again.
watch(production, (now, before) => {
  if (now && !before) form.value.attach = { console: false, network: false }
})
/** Yoda's limits (an older core's win: it may take fewer files), or the shared ones in standalone mode. */
const limits = computed<Limits>(() => {
  const l = session.value?.limits
  return l
    ? { maxFiles: l.maxFiles, maxMediaFiles: l.maxMediaFiles ?? Math.max(1, l.maxFiles - 2), maxReportBytes: l.maxReportBytes, compressImageAbove: l.compressImageAbove ?? DEFECT_LIMITS.compressImageAbove, perRole: l.perRole }
    : DEFECT_LIMITS
})
const severities = DefectSeverity.options
// Test environments: the work items on this test site, offered only while the report goes to that project.
const testingChoices = computed(() => {
  const testing = props.draft.testing
  if (!testing?.workItems.length || (testing.projectId && testing.projectId !== form.value.projectId)) return []
  return [
    ...testing.workItems.map((w) => ({ value: w.id, title: w.state === 'ready' ? w.title : `${w.title} (${t(`report.testingState.${w.state}`)})` })),
    { value: '', title: t('report.testingNone') },
  ]
})
watch(testingChoices, (c) => {
  if (!c.length) form.value.testingWorkItemId = ''
})
const buildText = ref(detected.value ? [detected.value.repo, detected.value.branch, detected.value.commit].filter(Boolean).join(' · ') : '')

const files = computed<ReviewFile[]>(() => {
  const out: ReviewFile[] = []
  const above = limits.value.compressImageAbove ?? DEFECT_LIMITS.compressImageAbove
  props.draft.captures.forEach((c, i) => {
    const blobs = captureFiles(c)
    const held = production.value && isVideoKind(c.kind)
    out.push({
      key: c.id,
      label: t('review.captureLabel', { n: i + 1, kind: t(`editor.kind.${c.kind}`) }),
      bytes: blobs.reduce((n, b) => n + b.size, 0),
      detail: [c.caption.trim(), c.kind === 'buffer' ? t('review.parts', { n: blobs.length }) : ''].filter(Boolean).join(' · '),
      included: c.include && !held,
      disabled: held,
      note: held ? t('review.productionVideo') : isImageKind(c.kind) && c.include && (c.blob?.size ?? 0) > above ? t('review.willCompress') : '',
      pending: capturePending(c),
      capture: true,
    })
  })
  if (props.draft.console.length) out.push({ key: 'console', label: t('review.console'), bytes: JSON.stringify(props.draft.console).length, detail: t('review.entries', { n: props.draft.console.length }), included: form.value.attach.console })
  if (props.draft.network.length) out.push({ key: 'network', label: t('review.network'), bytes: JSON.stringify(props.draft.network).length, detail: t('review.entries', { n: props.draft.network.length }), included: form.value.attach.network })
  return out
})
/** The space the report takes as it stands (images before any compression) against the limits. */
const space = computed(() => {
  const going = files.value.filter((f) => f.included)
  const mediaFiles = props.draft.captures.filter((c) => c.include && !(production.value && isVideoKind(c.kind))).reduce((n, c) => n + captureFiles(c).length, 0)
  return { used: going.reduce((n, f) => n + f.bytes, 0), max: limits.value.maxReportBytes, mediaFiles, maxMediaFiles: limits.value.maxMediaFiles ?? limits.value.maxFiles }
})
function setIncluded(key: string, on: boolean) {
  if (key === 'console' || key === 'network') form.value.attach = { ...form.value.attach, [key]: on }
  else {
    const c = props.draft.captures.find((x) => x.id === key)
    if (c) c.include = on
  }
}

async function load() {
  if (standalone.value) return
  profile.value = await getProfile(props.draft.profileId)
  if (!profile.value) {
    loadError.value = t('report.noProfile')
    return
  }
  if (profile.value.needsReconnect) reconnect.value = true
  const r = (await chrome.runtime.sendMessage({ type: 'session.get', profileId: props.draft.profileId })) as { ok: boolean; session?: unknown; error?: string }
  if (!r?.ok) {
    if (r?.error === 'reconnect') reconnect.value = true
    else loadError.value = t('report.sessionFailed')
    return
  }
  session.value = ExtensionSession.parse(r.session)
  if (!form.value.projectId || !project.value) form.value.projectId = session.value.projects[0]?.id ?? ''
}

function doReconnect() {
  if (!profile.value) return
  // From this click, before any await (permissions and the auth window need it).
  void onConnectClick(profile.value.url).then((r) => {
    if (r.ok) {
      reconnect.value = false
      error.value = ''
      void load()
    }
  })
}

/** Mosaic regions, a trim or a crop on a video that goes and no apply has burned in yet (decision 1). */
const mosaicPending = computed(() => anyPending(props.draft))
const mbText = (n: number) => `${Math.round(n / 1024 / 1024)} MB`
/** Why the prepared files do not fit the limits, said for the tester; '' when they fit. */
function limitError(list: { role: AttachmentRole; sizeBytes: number }[]): string {
  const problem = defectLimitProblem(list, limits.value)
  if (!problem) return ''
  if (problem === 'files') return t('report.error.limit.files', { max: limits.value.maxFiles })
  if (problem === 'media') return t('report.error.limit.media', { max: limits.value.maxMediaFiles ?? limits.value.maxFiles })
  if (problem === 'total') return t('report.error.limit.total', { max: mbText(limits.value.maxReportBytes) })
  const role = problem.slice(5) as AttachmentRole
  return t('report.error.limit.role', { kind: isMediaRole(role) ? t(`editor.kind.${role}`) : t(`review.${role}`), max: mbText(limits.value.perRole[role] ?? 0) })
}
/** Saving locally needs no Yoda: a title, the check, and no unapplied video mosaic. */
const canSave = computed(() => !!form.value.title.trim() && form.value.confirmedNoPatientData && !mosaicPending.value && !saving.value && !sending.value && !props.reloading)
const canSend = computed(
  () => !!form.value.title.trim() && !!form.value.projectId && form.value.confirmedNoPatientData && !mosaicPending.value && !sending.value && !reconnect.value && !props.reloading,
)

async function send() {
  if (!canSend.value) return
  sending.value = true
  error.value = ''
  try {
    await props.save?.()
    const images = await props.prepare({ attach: form.value.attach, limits: limits.value })
    const edited = buildText.value.trim() && detected.value && buildText.value !== [detected.value.repo, detected.value.branch, detected.value.commit].filter(Boolean).join(' · ')
    const f: ReportForm = { ...form.value, build: edited || (buildText.value.trim() && !detected.value) ? { commit: buildText.value.trim() } : null }
    const { report, files: parts } = buildReport(props.draft, f, {
      production: production.value,
      extensionVersion: chrome.runtime.getManifest().version_name ?? chrome.runtime.getManifest().version,
      images,
    })
    const tooBig = limitError(report.attachments)
    if (tooBig) {
      error.value = tooBig
      return
    }
    const r = await sendReport(props.draft.id, report, parts, defaultDeps(props.draft.profileId))
    if (r.ok) {
      created.value = r.created
      emit('sent', r.created)
    } else if (r.error === 'reconnect') reconnect.value = true
    else error.value = errorText(r)
  } catch (e) {
    error.value = e instanceof Error && e.message === 'mosaic_not_applied' ? t('report.error.mosaicNotApplied') : e instanceof Error ? e.message : String(e)
  } finally {
    sending.value = false
  }
}

/** Saves the report in this browser (standalone mode, or "send later" when Yoda is not reachable), then opens it. */
async function saveLocal() {
  if (!canSave.value) return
  saving.value = true
  error.value = ''
  try {
    await props.save?.()
    const images = await props.prepare({ attach: form.value.attach, limits: limits.value })
    const edited = buildText.value.trim() && detected.value && buildText.value !== [detected.value.repo, detected.value.branch, detected.value.commit].filter(Boolean).join(' · ')
    const f: ReportForm = { ...form.value, build: edited || (buildText.value.trim() && !detected.value) ? { commit: buildText.value.trim() } : null }
    // Reopened to edit its images: the same report (and its Idempotency-Key) is replaced.
    const previous = props.draft.savedReportId ? await getReport(props.draft.savedReportId) : null
    const saved = savedFromDraft(props.draft, f, {
      extensionVersion: chrome.runtime.getManifest().version_name ?? chrome.runtime.getManifest().version,
      images,
      now: Date.now(),
      ...(previous ? { id: previous.id, idempotencyKey: previous.idempotencyKey } : {}),
    })
    // The same limits as Yoda's: a saved report can still be sent there later.
    const tooBig = limitError(saved.files.map((x) => ({ role: x.role, sizeBytes: x.blob.size })))
    if (tooBig) {
      error.value = tooBig
      return
    }
    await putReport(saved)
    await deleteDraft(props.draft.id)
    emit('saved', saved.id)
    location.href = chrome.runtime.getURL(`src/reports/index.html?id=${saved.id}`)
  } catch (e) {
    error.value =
      e instanceof StorageFullError ? t('local.error.storageFull') : e instanceof Error && e.message === 'mosaic_not_applied' ? t('report.error.mosaicNotApplied') : e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}

function errorText(r: { error: string; reason?: string; retryAfter?: number }): string {
  if (r.error === 'too_large') return t('report.error.tooLarge')
  if (r.error === 'unsupported_type') return t('report.error.type')
  if (r.reason === 'video_on_production') return t('report.error.videoOnProduction')
  if (r.error === 'rate_limited') return t('report.error.rateLimited', { s: r.retryAfter ?? 60 })
  if (r.error === 'network') return t('report.error.network')
  if (r.error === 'mosaic_not_applied') return t('report.error.mosaicNotApplied')
  return t('report.error.other')
}

onMounted(load)
</script>

<template>
  <div class="report pa-4" data-testid="report-form">
    <v-alert v-if="created" type="success" variant="tonal" class="mb-3" data-testid="report-sent">
      {{ t('report.sent') }}
      <a :href="created.url" target="_blank" rel="noopener" data-testid="report-link">{{ created.title }}</a>
    </v-alert>
    <template v-else>
      <v-alert v-if="standalone" type="info" variant="tonal" density="compact" class="mb-3" icon="mdi-laptop" data-testid="report-standalone">
        <div class="font-weight-medium">{{ t('local.modeTitle') }}</div>
        <div class="text-caption">{{ t('local.modeHint') }}</div>
      </v-alert>
      <v-alert v-if="!standalone && reconnect" type="info" variant="tonal" class="mb-3" data-testid="report-reconnect">
        {{ t('report.reconnectText') }}
        <template #append><v-btn size="small" color="primary" variant="flat" data-testid="reconnect" @click="doReconnect">{{ t('connect.reconnect') }}</v-btn></template>
      </v-alert>
      <v-alert v-if="!standalone && loadError" type="warning" variant="tonal" class="mb-3">{{ loadError }}</v-alert>
      <v-select
        v-if="!standalone"
        v-model="form.projectId"
        :items="session?.projects ?? []"
        item-title="name"
        item-value="id"
        :label="t('report.project')"
        class="mb-2"
        data-testid="report-project"
      />
      <template v-if="!standalone && testingChoices.length">
        <v-select
          v-model="form.testingWorkItemId"
          :items="testingChoices"
          :label="t('report.testing')"
          :hint="t('report.testingHint')"
          persistent-hint
          class="mb-2"
          data-testid="report-testing"
        />
        <v-checkbox
          v-if="form.testingWorkItemId"
          v-model="form.blocksRelease"
          :label="t('report.blocksRelease')"
          :hint="t('report.blocksReleaseHint')"
          persistent-hint
          density="compact"
          class="mb-3"
          data-testid="report-blocks-release"
        />
      </template>
      <v-btn-toggle v-model="form.kind" mandatory density="compact" color="primary" class="mb-3" data-testid="report-kind">
        <v-btn value="defect" size="small" data-testid="kind-defect">{{ t('report.kind.defect') }}</v-btn>
        <v-btn value="bug_fix_request" size="small" data-testid="kind-bug_fix_request">{{ t('report.kind.bug_fix_request') }}</v-btn>
      </v-btn-toggle>
      <v-text-field v-model="form.title" :label="`${t('report.title')} *`" maxlength="200" class="mb-2" data-testid="report-title" />
      <div class="text-caption mb-1">{{ t('report.severity') }}</div>
      <v-chip-group v-model="form.severity" mandatory selected-class="text-primary" class="mb-1" data-testid="report-severity">
        <v-chip v-for="s in severities" :key="s" :value="s" filter :data-testid="`severity-${s}`">{{ t(`report.sev.${s}`) }}</v-chip>
      </v-chip-group>
      <p class="text-caption text-medium-emphasis mb-3">{{ t('report.priorityHint', { p: t(`report.priority.${severityPriority(form.severity)}`) }) }}</p>
      <div class="text-caption mb-1">{{ t('report.steps') }}</div>
      <v-text-field v-for="(_, i) in form.steps" :key="i" v-model="form.steps[i]" :prefix="`${i + 1}.`" maxlength="500" class="mb-1" :data-testid="`report-step-${i}`" />
      <v-btn v-if="form.steps.length < 30" size="small" variant="text" prepend-icon="mdi-plus" class="mb-2" data-testid="report-step-add" @click="form.steps.push('')">{{ t('report.addStep') }}</v-btn>
      <v-textarea v-model="form.expected" :label="t('report.expected')" rows="2" maxlength="2000" class="mb-2" data-testid="report-expected" />
      <v-textarea v-model="form.actual" :label="t('report.actual')" rows="2" maxlength="2000" class="mb-2" data-testid="report-actual" />
      <v-textarea v-model="form.description" :label="t('report.description')" rows="2" maxlength="10000" class="mb-3" data-testid="report-description" />

      <h3 class="text-subtitle-2 mb-1">{{ t('report.environment') }}</h3>
      <v-text-field v-model="buildText" :label="t('report.build')" :hint="detected ? t('report.buildSource', { s: t(`report.source.${detected.source}`) }) : t('report.buildNone')" persistent-hint class="mb-2" data-testid="report-build" />
      <div class="text-caption text-medium-emphasis report__page" data-testid="report-page">{{ draft.metadata?.page.url ?? draft.tabUrl }}</div>
      <v-switch v-model="form.includeQuery" :label="t('report.includeQuery')" hide-details class="mb-3" data-testid="report-include-query" />

      <ReviewPanel
        v-model:confirmed="form.confirmedNoPatientData"
        v-model:sensitive="form.textMayContainPatientData"
        :files="files"
        :space="space"
        @include="setIncluded"
        @open="(id: string) => emit('select', id)"
        :no-ai="!!project?.noAi"
        :production="production"
        :standalone="standalone"
      />
      <v-alert v-if="mosaicPending" type="warning" variant="tonal" density="compact" class="mt-3" data-testid="report-mosaic-pending">{{ t('report.error.mosaicNotApplied') }}</v-alert>
      <v-alert v-if="error" type="error" variant="tonal" class="mt-3" data-testid="report-error">{{ error }}</v-alert>
      <v-btn v-if="standalone" block color="primary" size="large" class="mt-4" prepend-icon="mdi-content-save-outline" :disabled="!canSave" :loading="saving" data-testid="report-save-local" @click="saveLocal">{{ t('local.save') }}</v-btn>
      <template v-else>
        <v-btn block color="primary" size="large" class="mt-4" :disabled="!canSend" :loading="sending" data-testid="report-send" @click="send">{{ t('report.send') }}</v-btn>
        <v-btn block variant="text" class="mt-1" prepend-icon="mdi-content-save-outline" :disabled="!canSave" :loading="saving" data-testid="report-save-local" @click="saveLocal">{{ t('local.saveLater') }}</v-btn>
      </template>
    </template>
  </div>
</template>

<style scoped>
.report__page { overflow-wrap: anywhere; }
</style>
