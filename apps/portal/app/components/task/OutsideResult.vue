<script setup lang="ts">
import type {
  Attachment,
  ExpectedResult,
  OutsideBrief,
  OutsideLinkIssued,
  OutsideLinkView,
  OutsideProposal,
  OutsideResultOutcome,
  OutsideView,
  ResultIssue,
  TaskViewData,
} from '@yoda/shared'
import { composeResultText } from '@yoda/shared'
import { validateUpload } from '~/utils/upload'

/**
 * A task done outside Yoda (docs/design/code-agent-handoff.md §14.3, §14.5): the brief to work from (copy or
 * download), วางผลงาน, the filled result pasted back, the draft's result files (drop box, named-file matching) and a
 * temporary hand-back link for an AI assistant. Yoda checks the result and files; the person still submits in Yoda.
 */
const props = defineProps<{
  taskId: string
  canBrief: boolean
  canPaste: boolean
  seed?: TaskViewData | null
  expected?: ExpectedResult | null
  draftFiles?: Attachment[]
  link?: OutsideLinkView | null
  canLink?: boolean
  noAi?: boolean
  canRevokeLink?: boolean
  /** A result the AI posted, waiting for the person. */
  proposal?: OutsideProposal | null
  canRestore?: boolean
  /** Saves what is being typed on the page; false when it could not. */
  flush?: () => Promise<boolean>
}>()
const emit = defineEmits<{ pasted: []; refresh: []; files: [Attachment[]]; 'link-changed': [OutsideLinkView | null] }>()
const { t, te, locale } = useI18n()
const api = useApi()
const { uploadDraftFile, removeDraftFile } = useUpload()

const brief = ref<OutsideBrief | null>(null)
const promised = ref(false)
const copied = ref(false)
const pasting = ref(false)
const bundle = ref('')
const reason = ref('')
const outcome = ref<OutsideResultOutcome | null>(null)
const busy = ref('')
const error = ref('')

const th = computed(() => locale.value === 'th')
const say = (i: ResultIssue) => (th.value ? i.th : i.en) + (i.path ? ` (${i.path})` : '')
const ready = computed(() => !!brief.value && (!brief.value.personOnly || promised.value))

// Result files in the person's draft (the same list the task page submits in attachmentIds).
const files = ref<Attachment[]>([...(props.draftFiles ?? [])])
const fileInput = ref<HTMLInputElement | null>(null)
const uploading = ref(false)
const dragging = ref(false)
const removing = ref('')
const pendingName = ref<string | null>(null)
const keepFromAi = ref(false)
watch(
  () => props.draftFiles,
  (v) => {
    if (v) files.value = [...v]
  },
)

// Temporary hand-back link for an AI assistant: the token is shown once, never read back.
const currentLink = ref<OutsideLinkView | null>(props.link ?? null)
watch(
  () => props.link,
  (v) => {
    currentLink.value = v ?? null
  },
)
const issued = ref<OutsideLinkIssued | null>(null)
const linkBusy = ref('')
const linkCopied = ref(false)
const instructionCopied = ref(false)
const canCreateLink = computed(() => props.canLink === true)
const linkActive = computed(() => currentLink.value?.state === 'active')
/** The assignee; also a planner or an admin, who only see it to end it. */
const canRevoke = computed(() => linkActive.value && (props.canPaste || props.canRevokeLink === true))
const showLink = computed(() => canRevoke.value || (props.canPaste && (canCreateLink.value || !!currentLink.value)))

const proposalText = computed(() => (props.proposal ? composeResultText(props.proposal.data, props.proposal.text, th.value ? 'th' : 'en') : ''))
const useReason = ref('')
watch(
  () => props.proposal?.id,
  () => {
    useReason.value = ''
  },
)

const time = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString(th.value ? 'th-TH' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : ''

/** Names the task's expected result or the pasted bundle says must be attached. */
const namedFiles = computed(() => {
  const names = new Set<string>()
  if (props.expected) {
    for (const o of props.expected.outputs) if (o.kind === 'files') for (const f of o.files) names.add(f.name)
  }
  for (const n of [...(outcome.value?.files ?? []), ...(props.proposal?.files ?? [])]) names.add(n)
  return [...names]
})
const normName = (name: string) => (name.split(/[\\/]/).pop() ?? name).trim().toLowerCase()
const hasFile = (name: string) => files.value.some((f) => normName(f.fileName) === normName(name))

function fail(e: unknown) {
  const key = (e as { key?: string })?.key
  if (key) {
    error.value = t(key)
    return
  }
  const r = (e as { data?: { reason?: string } })?.data?.reason
  error.value = r && te(`outside.reason.${r}`) ? t(`outside.reason.${r}`) : t(errorKey(e))
}

async function openBrief() {
  busy.value = 'brief'
  error.value = ''
  copied.value = false
  promised.value = false
  try {
    brief.value = await api<OutsideBrief>(`/tasks/${props.taskId}/outside/brief`, { method: 'POST', body: { seed: props.seed ?? null } })
  } catch (e) {
    fail(e)
  } finally {
    busy.value = ''
  }
}

async function copyBrief() {
  if (!ready.value) return
  try {
    await navigator.clipboard.writeText(brief.value!.markdown)
    copied.value = true
  } catch {
    // the download stays
  }
}

function download() {
  if (!ready.value) return
  const url = URL.createObjectURL(new Blob([brief.value!.markdown], { type: 'text/markdown;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = brief.value!.fileName
  a.click()
  URL.revokeObjectURL(url)
}

/** Replacing the draft keeps a copy of it on the server, so what is on screen must be there first. */
async function saved(): Promise<boolean> {
  if (!props.flush || (await props.flush())) return true
  error.value = t('outside.saveFirst')
  return false
}

/** The AI's waiting result: use it (the earlier draft is kept), dismiss it; or bring the earlier draft back. */
async function decide(action: 'use' | 'dismiss' | 'restore') {
  busy.value = action
  error.value = ''
  try {
    if (action !== 'dismiss' && !(await saved())) return
    const reason = useReason.value.trim()
    const out = await api<{ applied: boolean }>(`/tasks/${props.taskId}/outside/proposal`, {
      method: 'POST',
      body: { action, ...(action === 'restore' ? {} : { id: props.proposal?.id }), ...(action === 'use' && reason ? { reason } : {}) },
    })
    if (out.applied) emit('pasted')
    else emit('refresh')
  } catch (e) {
    fail(e)
    emit('refresh')
  } finally {
    busy.value = ''
  }
}

async function check(withReason = false) {
  busy.value = withReason ? 'keep' : 'check'
  error.value = ''
  try {
    if (!(await saved())) return
    outcome.value = await api<OutsideResultOutcome>(`/tasks/${props.taskId}/outside/result`, {
      method: 'POST',
      body: { bundle: bundle.value, ...(withReason && reason.value.trim() ? { reason: reason.value.trim() } : {}) },
    })
    if (outcome.value.applied) {
      bundle.value = ''
      reason.value = ''
      emit('pasted')
    }
  } catch (e) {
    fail(e)
  } finally {
    busy.value = ''
  }
}

function pickFile(targetName: string | null = null) {
  pendingName.value = targetName
  fileInput.value?.click()
}

async function uploadFiles(list: FileList | File[] | null | undefined, targetName: string | null = null) {
  const chosen = Array.from(list ?? [])
  if (!chosen.length || uploading.value) return
  if (targetName && normName(chosen[0]!.name) !== normName(targetName)) {
    error.value = t('outside.fileNameMismatch', { name: targetName })
    if (fileInput.value) fileInput.value.value = ''
    return
  }
  error.value = ''
  uploading.value = true
  try {
    for (const f of chosen) {
      const bad = validateUpload(f)
      if (bad) {
        error.value = t(bad)
        continue
      }
      const a = await uploadDraftFile(props.taskId, f, { noAi: !!props.noAi || keepFromAi.value })
      if (!files.value.some((x) => x.id === a.id)) files.value = [...files.value, a]
      emit('files', files.value)
    }
  } catch (e) {
    fail(e)
  } finally {
    uploading.value = false
    pendingName.value = null
    if (fileInput.value) fileInput.value.value = ''
  }
}

function onDrop(e: DragEvent) {
  dragging.value = false
  void uploadFiles(e.dataTransfer?.files)
}

async function removeFile(a: Attachment) {
  removing.value = a.id
  error.value = ''
  try {
    await removeDraftFile(props.taskId, a.id)
  } catch (e) {
    // 404: already removed in another tab, so it leaves this list too.
    if ((e as { key?: string })?.key !== 'errors.notFound') {
      fail(e)
      return
    }
  } finally {
    removing.value = ''
  }
  files.value = files.value.filter((x) => x.id !== a.id)
  emit('files', files.value)
}

async function createLink() {
  linkBusy.value = 'create'
  error.value = ''
  linkCopied.value = false
  instructionCopied.value = false
  try {
    const out = await api<OutsideLinkIssued>(`/tasks/${props.taskId}/outside/link`, { method: 'POST' })
    issued.value = out
    currentLink.value = out.link
    emit('link-changed', out.link)
  } catch (e) {
    fail(e)
  } finally {
    linkBusy.value = ''
  }
}

async function revokeLink() {
  linkBusy.value = 'revoke'
  error.value = ''
  try {
    const view = await api<OutsideView>(`/tasks/${props.taskId}/outside/link/revoke`, { method: 'POST' })
    currentLink.value = view.link
    issued.value = null
    emit('link-changed', view.link)
  } catch (e) {
    fail(e)
  } finally {
    linkBusy.value = ''
  }
}

async function copyLink() {
  if (!issued.value) return
  try {
    await navigator.clipboard.writeText(issued.value.tokenUrl)
    linkCopied.value = true
  } catch {
    // the URL stays selectable
  }
}

async function copyInstruction() {
  if (!issued.value) return
  try {
    await navigator.clipboard.writeText(issued.value.instruction)
    instructionCopied.value = true
  } catch {
    // the instruction stays visible
  }
}
</script>

<template>
  <div class="outside-result mb-3" data-testid="outside-result">
    <v-alert v-if="error" type="error" density="compact" class="mb-2" closable @click:close="error = ''">{{ error }}</v-alert>
    <p v-if="canPaste" class="text-body-2 mb-2" data-testid="outside-paste-hint">{{ t('outside.pasteHint') }}</p>
    <div class="d-flex flex-wrap ga-2 mb-2">
      <v-btn v-if="canBrief" size="small" variant="tonal" color="primary" prepend-icon="mdi-file-document-outline" :loading="busy === 'brief'" data-testid="outside-brief" @click="openBrief">{{ t('outside.brief') }}</v-btn>
      <v-btn v-if="canPaste" size="small" variant="tonal" prepend-icon="mdi-clipboard-arrow-down-outline" data-testid="outside-paste" @click="pasting = !pasting">{{ t('outside.paste') }}</v-btn>
    </div>

    <!-- The brief: copy or download (D18: a no-AI project's brief is for a person only). -->
    <div v-if="brief" class="outside-box mb-2" data-testid="outside-brief-ready" :data-person-only="brief.personOnly">
      <v-alert v-if="brief.personOnly" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="outside-brief-no-ai">
        <div class="font-weight-medium">{{ t('outside.noAiBrief') }}</div>
        <v-checkbox v-model="promised" :label="t('outside.noAiPromise')" density="compact" hide-details data-testid="outside-brief-promise" />
      </v-alert>
      <p v-if="brief.sensitive" class="text-body-2 text-medium-emphasis mb-2">{{ t('outside.sensitiveBrief') }}</p>
      <p class="text-body-2 mb-2">{{ t('outside.briefHow') }}</p>
      <div class="d-flex flex-wrap ga-2">
        <v-btn size="small" :disabled="!ready" :variant="copied ? 'tonal' : 'outlined'" :color="copied ? 'success' : undefined" :prepend-icon="copied ? 'mdi-check' : 'mdi-content-copy'" data-testid="outside-brief-copy" @click="copyBrief">{{ copied ? t('outside.copied') : t('outside.copy') }}</v-btn>
        <v-btn size="small" :disabled="!ready" variant="outlined" prepend-icon="mdi-download" data-testid="outside-brief-download" @click="download">{{ t('outside.download') }}</v-btn>
      </div>
    </div>

    <!-- วางผลงาน: paste, check, keep (D17). -->
    <div v-if="pasting && canPaste" class="outside-box mb-2" data-testid="outside-paste-box">
      <v-textarea v-model="bundle" :label="t('outside.pasteLabel')" rows="6" auto-grow max-rows="16" counter="200000" maxlength="200000" class="mb-2" data-testid="outside-paste-text" />
      <v-btn size="small" color="primary" :disabled="!bundle.trim()" :loading="busy === 'check'" data-testid="outside-paste-check" @click="check(false)">{{ t('outside.pasteCheck') }}</v-btn>

      <template v-if="outcome">
        <v-alert v-if="outcome.applied" type="success" variant="tonal" density="compact" class="mt-2" data-testid="outside-paste-applied">{{ t(outcome.data ? 'outside.pasteAppliedForm' : 'outside.pasteAppliedText') }}</v-alert>
        <div v-if="outcome.blocking.length" class="mt-2" data-testid="outside-paste-blocking">
          <div class="text-subtitle-2 text-error">{{ t('outside.missing') }}</div>
          <ul class="outside-list text-body-2"><li v-for="(i, n) in outcome.blocking" :key="n">{{ say(i) }}</li></ul>
        </div>
        <div v-if="outcome.warnings.length" class="mt-2" data-testid="outside-paste-warnings">
          <div class="text-subtitle-2 text-warning">{{ t('outside.warnings') }}</div>
          <ul class="outside-list text-body-2"><li v-for="(i, n) in outcome.warnings" :key="n">{{ say(i) }}</li></ul>
          <div v-if="outcome.ok && !outcome.applied" class="d-flex flex-wrap align-center ga-2 mt-1">
            <v-text-field v-model="reason" :label="t('outside.keepReason')" hide-details maxlength="1000" class="outside-keep-reason" data-testid="outside-paste-reason" />
            <v-btn size="small" color="warning" variant="tonal" :disabled="!reason.trim()" :loading="busy === 'keep'" data-testid="outside-paste-keep" @click="check(true)">{{ t('outside.keepAnyway') }}</v-btn>
          </div>
        </div>
        <ul v-if="outcome.notes.length" class="outside-list text-body-2 text-medium-emphasis mt-2" data-testid="outside-paste-notes"><li v-for="(i, n) in outcome.notes" :key="n">{{ say(i) }}</li></ul>
      </template>
    </div>

    <!-- 1.117.11: a result the AI posted waits here; nothing the person typed changes until they use it. -->
    <div v-if="proposal && canPaste" class="outside-box mb-2" data-testid="outside-proposal">
      <h3 class="text-subtitle-2 mb-1">{{ t('outside.proposalTitle', { time: time(proposal.postedAt) }) }}</h3>
      <p class="text-body-2 text-medium-emphasis mb-2">{{ t('outside.proposalHint') }}</p>
      <pre class="outside-instruction mb-2" tabindex="0" data-testid="outside-proposal-text">{{ proposalText }}</pre>
      <div v-if="proposal.warnings.length" class="mb-2" data-testid="outside-proposal-warnings">
        <div class="text-subtitle-2 text-warning">{{ t('outside.warnings') }}</div>
        <ul class="outside-list text-body-2"><li v-for="(i, n) in proposal.warnings" :key="n">{{ say(i) }}</li></ul>
        <v-text-field v-model="useReason" :label="t('outside.keepReason')" hide-details maxlength="1000" class="mt-1" data-testid="outside-proposal-reason" />
      </div>
      <ul v-if="proposal.notes.length" class="outside-list text-body-2 text-medium-emphasis mb-2"><li v-for="(i, n) in proposal.notes" :key="n">{{ say(i) }}</li></ul>
      <div class="d-flex flex-wrap ga-2">
        <v-btn size="small" color="primary" :disabled="!!busy || (proposal.warnings.length > 0 && !useReason.trim())" :loading="busy === 'use'" data-testid="outside-proposal-use" @click="decide('use')">{{ t('outside.proposalUse') }}</v-btn>
        <v-btn size="small" variant="text" :disabled="!!busy" :loading="busy === 'dismiss'" data-testid="outside-proposal-dismiss" @click="decide('dismiss')">{{ t('outside.proposalDismiss') }}</v-btn>
      </div>
    </div>
    <div v-if="canRestore && canPaste" class="d-flex flex-wrap align-center ga-2 mb-2 text-body-2" data-testid="outside-restore">
      <span>{{ t('outside.restoreHint') }}</span>
      <v-btn size="small" variant="outlined" :disabled="!!busy" :loading="busy === 'restore'" data-testid="outside-restore-btn" @click="decide('restore')">{{ t('outside.restore') }}</v-btn>
    </div>

    <!-- 1.117.11: result files in the draft: drop zone / file picker, list with remove, and named files matched. -->
    <div v-if="canPaste" class="outside-box mb-2" data-testid="outside-files">
      <h3 class="text-subtitle-2 mb-1">{{ t('outside.filesTitle') }}</h3>
      <p class="text-body-2 text-medium-emphasis mb-2">{{ t('outside.filesNote') }}</p>
      <p v-if="noAi" class="text-body-2 text-medium-emphasis mb-2" data-testid="outside-files-no-ai">{{ t('outside.noAiFiles') }}</p>
      <div
        class="outside-drop"
        :class="{ 'outside-drop--over': dragging }"
        role="button"
        tabindex="0"
        data-testid="outside-dropzone"
        @click="pickFile(null)"
        @keydown.enter.prevent="pickFile(null)"
        @keydown.space.prevent="pickFile(null)"
        @dragover.prevent="dragging = true"
        @dragleave="dragging = false"
        @drop.prevent="onDrop"
      >
        <v-icon icon="mdi-cloud-upload-outline" size="20" class="me-1" aria-hidden="true" />
        <span>{{ uploading ? t('outside.uploading') : t('outside.dropHere') }}</span>
        <input ref="fileInput" type="file" multiple hidden data-testid="outside-file-input" @click.stop @change="uploadFiles(($event.target as HTMLInputElement).files, pendingName)" />
      </div>
      <v-checkbox v-if="!noAi" v-model="keepFromAi" :label="t('outside.keepFromAi')" density="compact" hide-details data-testid="outside-files-keep" />
      <p v-if="files.length" class="text-caption text-medium-emphasis mt-1 mb-1">{{ t('outside.filesNeedSubmit') }}</p>
      <div v-if="files.length" class="d-flex flex-wrap ga-2 mt-2" data-testid="outside-file-list">
        <!-- Controlled: the chip goes when the file does, not when a removal that may fail is asked for. -->
        <v-chip
          v-for="f in files"
          :key="f.id"
          :model-value="true"
          size="small"
          variant="tonal"
          color="primary"
          closable
          :disabled="removing === f.id"
          data-testid="outside-file-chip"
          @update:model-value="() => {}"
          @click:close="removeFile(f)"
        >
          <v-icon icon="mdi-paperclip" size="14" class="me-1" aria-hidden="true" />{{ f.fileName }}
        </v-chip>
      </div>
      <div v-if="namedFiles.length" class="mt-3" data-testid="outside-named-files">
        <div class="text-subtitle-2 mb-1">{{ t('outside.fileNamed') }}</div>
        <ul class="outside-list text-body-2">
          <li v-for="name in namedFiles" :key="name" data-testid="outside-named-file">
            <span>{{ name }}</span>
            <v-chip v-if="hasFile(name)" size="x-small" color="success" variant="tonal" class="ms-1" data-testid="outside-named-matched">{{ t('outside.fileMatched') }}</v-chip>
            <template v-else>
              <v-chip size="x-small" color="warning" variant="tonal" class="ms-1" data-testid="outside-named-missing">{{ t('outside.fileMissing') }}</v-chip>
              <v-btn size="x-small" variant="text" color="primary" class="ms-1" data-testid="outside-named-upload" @click="pickFile(name)">{{ t('outside.fileUploadFor', { name }) }}</v-btn>
            </template>
          </li>
        </ul>
      </div>
    </div>

    <!-- 1.117.11: temporary hand-back link for an AI assistant (shown once: token is stored hashed only). -->
    <div v-if="showLink" class="outside-box mb-2" data-testid="outside-link">
      <h3 class="text-subtitle-2 mb-1">{{ t('outside.linkTitle') }}</h3>
      <p class="text-body-2 text-medium-emphasis mb-2">{{ t('outside.linkHint') }}</p>
      <div v-if="currentLink" class="d-flex flex-wrap align-center ga-2 text-body-2 mb-2" data-testid="outside-link-status" :data-state="currentLink.state">
        <v-chip size="small" variant="tonal" :color="currentLink.state === 'active' ? 'primary' : undefined">{{ t(`outside.link${currentLink.state[0]!.toUpperCase()}${currentLink.state.slice(1)}`) }}</v-chip>
        <span class="text-medium-emphasis">{{ t('outside.linkExpires', { time: time(currentLink.expiresAt) }) }}</span>
        <span v-if="currentLink.fileCount" class="text-medium-emphasis">{{ t('outside.linkFiles', { n: currentLink.fileCount }) }}</span>
      </div>
      <div v-if="issued && linkActive" class="mb-2" data-testid="outside-link-issued">
        <p class="text-caption text-medium-emphasis mb-1">{{ t('outside.linkOnce') }}</p>
        <div class="text-subtitle-2 mb-1">{{ t('outside.linkInstructionTitle') }}</div>
        <pre class="outside-instruction mb-2" data-testid="outside-link-instruction">{{ issued.instruction }}</pre>
        <v-btn size="small" :variant="instructionCopied ? 'tonal' : 'outlined'" :color="instructionCopied ? 'success' : undefined" :prepend-icon="instructionCopied ? 'mdi-check' : 'mdi-content-copy'" data-testid="outside-link-copy-instruction" @click="copyInstruction">{{ instructionCopied ? t('outside.copied') : t('outside.linkCopyInstruction') }}</v-btn>
        <p class="text-caption text-medium-emphasis mt-2 mb-1">{{ t('outside.linkUrlHint') }}</p>
        <div class="d-flex flex-wrap align-center ga-2 mb-2">
          <code class="outside-command outside-link-url" data-testid="outside-link-url">{{ issued.tokenUrl }}</code>
          <v-btn size="small" :variant="linkCopied ? 'tonal' : 'outlined'" :color="linkCopied ? 'success' : undefined" :prepend-icon="linkCopied ? 'mdi-check' : 'mdi-content-copy'" data-testid="outside-link-copy" @click="copyLink">{{ linkCopied ? t('outside.copied') : t('outside.linkCopy') }}</v-btn>
        </div>
      </div>
      <div v-if="canCreateLink || canRevoke" class="d-flex flex-wrap ga-2">
        <v-btn v-if="canCreateLink && linkActive" size="small" variant="outlined" :loading="linkBusy === 'create'" data-testid="outside-link-regenerate" @click="createLink">{{ t('outside.linkRegenerate') }}</v-btn>
        <v-btn v-else-if="canCreateLink" size="small" color="primary" :loading="linkBusy === 'create'" data-testid="outside-link-create" @click="createLink">{{ t('outside.linkCreate') }}</v-btn>
        <v-btn v-if="canRevoke" size="small" variant="text" color="error" :loading="linkBusy === 'revoke'" data-testid="outside-link-revoke" @click="revokeLink">{{ t('outside.linkRevoke') }}</v-btn>
      </div>
    </div>
  </div>
</template>

<style scoped>
.outside-box { padding: 10px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.outside-list { padding-inline-start: 20px; }
.outside-keep-reason { flex: 1 1 260px; min-width: 0; }
.outside-drop {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 14px 10px;
  border: 1px dashed rgba(var(--v-border-color), var(--v-border-opacity));
  border-radius: 8px;
  cursor: pointer;
  text-align: center;
}
.outside-drop--over { background: rgba(var(--v-theme-primary), 0.08); border-color: rgb(var(--v-theme-primary)); }
.outside-link-url { max-width: 100%; overflow-wrap: anywhere; }
.outside-command {
  flex: 1 1 320px;
  min-width: 0;
  padding: 6px 10px;
  border-radius: 6px;
  background: rgba(var(--v-theme-on-surface), 0.06);
  font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.8125rem;
  overflow-wrap: anywhere;
}
.outside-instruction {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(var(--v-theme-on-surface), 0.05);
  font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.75rem;
  max-height: 180px;
  overflow: auto;
}
</style>
