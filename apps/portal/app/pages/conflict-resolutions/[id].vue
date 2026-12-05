<script setup lang="ts">
import { RESOLUTION_CONFIRMATION_MINUTES, type ConflictResolutionView } from '@yoda/shared'

/**
 * Large projects phase D (§4.6, the owner's D5/D6 change): an AI-proposed conflict resolution. A runner agent merged
 * the target into a copy of the item branch, resolved the conflicted files and ran the repository's checks in its
 * sandbox; this page shows the diff (conflicted files first, with how each was resolved) and the checks. A person
 * confirms it (bound to the commits shown, for a limited time) or overrides it: edits the resolve branch and checks
 * again, rejects it, or resolves it by hand on the host. Yoda merges it into the item branch only after a confirmation.
 */
definePageMeta({ crumbs: [{ key: 'nav.projects', to: '/projects' }] })

const { t, te } = useI18n()
const { dateTime, relative } = useDateFormat()
const route = useRoute()
const api = useApi()
const id = route.params.id as string

const view = ref<ConflictResolutionView | null>(null)
const loadFailure = ref<unknown>(null)
const error = ref('')
const busy = ref<string | null>(null)
const confirmOpen = ref(false)
const reasonOpen = ref<null | 'reject' | 'manual'>(null)
const reason = ref('')

const r = computed(() => view.value?.resolution ?? null)
/** The resolution changes only the conflicted files: the item's earlier code review still counts after it. */
const scopeOk = computed(() => !!r.value && r.value.scope.known && r.value.scope.outside.length === 0)
useBreadcrumb(() => (r.value ? [{ label: r.value.workItemTitle, to: `/work-items/${r.value.workItemId}` }, { label: t('conflicts.title') }] : []))

const STATE_COLOR: Record<string, string> = { requested: 'info', checking: 'info', proposed: 'primary', needs_attention: 'warning', applying: 'info', applied: 'success', rejected: 'default', manual: 'default', failed: 'error', superseded: 'default' }
const short = (s: string | null | undefined) => (s ? s.slice(0, 12) : '—')
const blockedText = (b: string) => (te(`conflicts.blocked.${b}`) ? t(`conflicts.blocked.${b}`) : b.startsWith('state_') ? t(`conflicts.state.${b.slice(6)}`) : b)
const failText = (e: unknown) => {
  const reasonCode = (e as { data?: { reason?: string } })?.data?.reason
  if (reasonCode && te(`conflicts.blocked.${reasonCode}`)) return t(`conflicts.blocked.${reasonCode}`)
  return t(errorKey(e))
}
const lineClass = (l: string) => (l.startsWith('+') ? 'cr-add' : l.startsWith('-') ? 'cr-del' : l.startsWith('@@') ? 'cr-hunk' : '')

async function load() {
  try {
    view.value = await api<ConflictResolutionView>(`/conflict-resolutions/${id}`)
    loadFailure.value = null
  } catch (e) {
    loadFailure.value = e
  }
}

async function act(key: string, fn: () => Promise<ConflictResolutionView>): Promise<boolean> {
  busy.value = key
  error.value = ''
  try {
    view.value = await fn()
    return true
  } catch (e) {
    error.value = failText(e)
    return false
  } finally {
    busy.value = null
  }
}

async function confirm() {
  const v = r.value
  if (!v?.headSha || !v.itemSha) return
  const ok = await act('confirm', () => api(`/conflict-resolutions/${id}/confirm`, { method: 'POST', body: { headSha: v.headSha, itemSha: v.itemSha } }))
  if (ok) confirmOpen.value = false
}

async function recheck() {
  await act('recheck', () => api(`/conflict-resolutions/${id}/recheck`, { method: 'POST' }))
}

async function sendReason() {
  const kind = reasonOpen.value
  if (!kind || !reason.value.trim()) return
  const ok = await act(kind, () => api(`/conflict-resolutions/${id}/${kind}`, { method: 'POST', body: { reason: reason.value.trim() } }))
  if (ok) {
    reasonOpen.value = null
    reason.value = ''
  }
}

onMounted(load)
useLiveEvents((e) => {
  if (r.value && e.projectId === r.value.projectId && (e.type.startsWith('conflict.') || e.type.startsWith('agent_task.'))) void load()
}, load)
</script>

<template>
  <div>
    <ErrorState v-if="loadFailure && !view" :error="loadFailure" data-testid="load-error" @retry="load" />
    <SkeletonDetail v-else-if="!view" />
    <template v-if="view && r">
      <PageHeader :title="t('conflicts.title')">
        <template #actions>
          <v-btn v-if="r.can.reject" variant="text" prepend-icon="mdi-close-circle-outline" data-testid="cr-reject" @click="reasonOpen = 'reject'">{{ t('conflicts.reject') }}</v-btn>
          <v-btn v-if="r.can.manual" variant="text" prepend-icon="mdi-hand-back-right-outline" data-testid="cr-manual" @click="reasonOpen = 'manual'">{{ t('conflicts.manual') }}</v-btn>
          <v-btn v-if="r.can.recheck" variant="tonal" prepend-icon="mdi-refresh" :loading="busy === 'recheck'" data-testid="cr-recheck" @click="recheck">{{ t('conflicts.recheck') }}</v-btn>
          <v-btn
            v-if="r.state === 'proposed' || r.state === 'needs_attention'"
            color="primary"
            prepend-icon="mdi-check-decagram-outline"
            :disabled="!r.can.confirm"
            data-testid="cr-confirm-open"
            @click="confirmOpen = true"
          >{{ t('conflicts.confirm') }}</v-btn>
        </template>
        <template #meta>
          <v-chip size="small" :color="STATE_COLOR[r.state]" variant="tonal" data-testid="cr-state">{{ t(`conflicts.state.${r.state}`) }}</v-chip>
          <span>{{ t('conflicts.attempt', { n: r.attempt }) }}</span>
          <NuxtLink :to="`/work-items/${r.workItemId}`">{{ r.workItemTitle }}</NuxtLink>
          <span v-if="r.requestedByName" class="text-medium-emphasis">{{ t('conflicts.requestedBy', { name: r.requestedByName }) }}</span>
          <span v-if="r.editorNames.length" class="text-medium-emphasis" data-testid="cr-editors">{{ t('conflicts.editedBy', { names: r.editorNames.join(', ') }) }}</span>
        </template>
      </PageHeader>

      <p class="text-body-2 text-medium-emphasis cr-intro">{{ t('conflicts.intro', { target: r.targetBranch }) }}</p>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="cr-error">{{ error }}</v-alert>
      <v-alert
        v-if="r.confirmBlocked && (r.state === 'proposed' || r.state === 'needs_attention')"
        type="warning"
        variant="tonal"
        density="compact"
        class="mb-3"
        data-testid="cr-blocked"
      >{{ blockedText(r.confirmBlocked) }}</v-alert>
      <v-alert v-else-if="r.reason && !['proposed', 'applied'].includes(r.state)" type="info" variant="tonal" density="compact" class="mb-3" data-testid="cr-reason">{{ blockedText(r.reason) }}</v-alert>
      <v-alert
        v-if="r.state !== 'superseded' && r.state !== 'rejected' && r.state !== 'manual' && r.state !== 'failed' && r.state !== 'requested'"
        :type="scopeOk ? 'success' : 'warning'"
        variant="tonal"
        density="compact"
        class="mb-3"
        data-testid="cr-scope"
        :data-scoped="scopeOk"
      >
        {{ scopeOk ? t('conflicts.scopeOk') : r.scope.outside.length ? t('conflicts.scopeOutside', { files: r.scope.outside.slice(0, 5).join(', '), n: r.scope.outside.length }) : t('conflicts.scopeUnknown') }}
      </v-alert>
      <v-alert v-if="r.confirmation" type="success" variant="tonal" density="compact" class="mb-3" data-testid="cr-confirmation">
        {{ r.state === 'applying' ? t('conflicts.confirmed') : '' }}
        {{ t('conflicts.confirmedBy', { name: r.confirmation.byName, when: relative(r.confirmation.at), expires: dateTime(r.confirmation.expiresAt) }) }}
      </v-alert>

      <div class="cr-grid">
        <v-card class="mb-4" data-testid="cr-summary">
          <v-card-text class="d-flex flex-column ga-2">
            <div class="d-flex align-center flex-wrap ga-2">
              <v-icon icon="mdi-source-branch" size="16" aria-hidden="true" />
              <code>{{ t('conflicts.branches', { branch: r.branch, item: r.itemBranch }) }}</code>
            </div>
            <div class="d-flex align-center flex-wrap ga-3 text-body-2">
              <a :href="r.mrUrl" target="_blank" rel="noopener noreferrer">{{ t('conflicts.mr') }} {{ r.repoPath }} !{{ r.mrIid }}</a>
              <a v-if="r.resolutionMr" :href="r.resolutionMr.url" target="_blank" rel="noopener noreferrer" data-testid="cr-resolution-mr">{{ t('conflicts.resolutionMr') }} !{{ r.resolutionMr.iid }}</a>
            </div>
            <div class="text-caption text-medium-emphasis cr-shas">
              <span>{{ r.itemBranch }} @ <code>{{ short(r.itemSha) }}</code></span>
              <span>{{ r.targetBranch }} @ <code>{{ short(r.targetSha) }}</code></span>
              <span>{{ r.branch }} @ <code>{{ short(r.headSha) }}</code></span>
            </div>
            <div v-if="r.confidence" class="d-flex align-center ga-2">
              <v-chip size="x-small" :color="r.confidence === 'low' ? 'warning' : r.confidence === 'high' ? 'success' : undefined" variant="tonal" data-testid="cr-confidence">{{ t(`conflicts.confidence.${r.confidence}`) }}</v-chip>
            </div>
            <div v-if="r.summary">
              <div class="text-caption text-medium-emphasis">{{ t('conflicts.summary') }}</div>
              <div class="text-body-2">{{ r.summary }}</div>
            </div>
            <div v-if="r.state === 'proposed' || r.state === 'needs_attention'" class="text-caption text-medium-emphasis" data-testid="cr-edit-hint">
              <v-icon icon="mdi-pencil-outline" size="14" aria-hidden="true" /> {{ t('conflicts.editHint', { branch: r.branch }) }}
            </div>
          </v-card-text>
        </v-card>

        <v-card class="mb-4" data-testid="cr-checks">
          <v-card-title class="text-subtitle-1">{{ t('conflicts.checks') }}</v-card-title>
          <v-card-text>
            <template v-if="r.checks">
              <div class="d-flex align-center flex-wrap ga-2 mb-2">
                <v-chip size="x-small" :color="r.checks.status === 'passing' ? 'success' : r.checks.status === 'failing' ? 'error' : undefined" variant="tonal" data-testid="cr-checks-status">
                  {{ t(`conflicts.checkStatus.${r.checks.status}`) }}
                </v-chip>
                <span class="text-caption text-medium-emphasis">{{ t(`conflicts.sandbox.${r.checks.sandbox}`) }} · {{ t('conflicts.checksAt', { sha: short(r.checks.sha) }) }}</span>
              </div>
              <v-alert v-if="!r.checks.current" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="cr-checks-stale">{{ t('conflicts.checksStale') }}</v-alert>
              <details v-for="c in r.checks.items" :key="c.name" class="cr-check">
                <summary>
                  <v-icon :icon="c.ok ? 'mdi-check-circle' : 'mdi-close-circle'" :color="c.ok ? 'success' : 'error'" size="14" aria-hidden="true" />
                  <span class="font-weight-medium">{{ c.name }}</span> <code>{{ c.command }}</code>
                </summary>
                <pre v-if="c.output" class="cr-output">{{ c.output }}</pre>
              </details>
            </template>
            <p v-else class="text-caption text-medium-emphasis mb-0">{{ t('conflicts.checkStatus.not_run') }}</p>
          </v-card-text>
        </v-card>
      </div>

      <v-card class="mb-4" data-testid="cr-files">
        <v-card-title class="text-subtitle-1">{{ t('conflicts.files', { n: view.files.length }) }}</v-card-title>
        <v-card-text>
          <p class="text-caption text-medium-emphasis" data-testid="cr-diff-source">{{ t(r.diffSource === 'delta' ? 'conflicts.diffDelta' : 'conflicts.diffCompare') }}</p>
          <v-alert v-if="view.filesError" type="info" variant="tonal" density="compact" class="mb-2">
            {{ view.filesError === 'truncated' ? t('conflicts.filesTruncated', { n: view.files.length }) : t('conflicts.filesError', { reason: view.filesError }) }}
          </v-alert>
          <p v-if="!view.files.length && !view.filesError" class="text-caption text-medium-emphasis mb-0">{{ t('conflicts.noFiles') }}</p>
          <details v-for="f in view.files" :key="f.path" class="cr-file" :open="f.conflicted" data-testid="cr-file" :data-conflicted="f.conflicted">
            <summary class="d-flex align-center flex-wrap ga-2">
              <code class="cr-path">{{ f.oldPath ? `${f.oldPath} → ` : '' }}{{ f.path }}</code>
              <v-chip v-if="f.conflicted" size="x-small" color="warning" variant="tonal">{{ t('conflicts.conflicted') }}</v-chip>
              <v-chip v-else-if="r.diffSource === 'delta'" size="x-small" color="error" variant="tonal" data-testid="cr-outside">{{ t('conflicts.outside') }}</v-chip>
            </summary>
            <div v-if="f.note" class="cr-note" data-testid="cr-note">
              <span class="text-caption text-medium-emphasis">{{ t('conflicts.noteLabel') }}:</span> {{ f.note }}
            </div>
            <pre class="cr-diff"><span v-for="(l, i) in f.diff.split('\n')" :key="i" :class="lineClass(l)">{{ l || ' ' }}</span></pre>
            <div v-if="f.truncated" class="text-caption text-medium-emphasis">{{ t('conflicts.diffCut') }}</div>
          </details>
        </v-card-text>
      </v-card>

      <v-card class="mb-4" data-testid="cr-audit">
        <v-card-title class="text-subtitle-1">{{ t('conflicts.audit') }}</v-card-title>
        <v-card-text>
          <p v-if="!r.audit.length" class="text-caption text-medium-emphasis mb-0">{{ t('conflicts.noAudit') }}</p>
          <div v-for="e in r.audit" :key="e.id" class="cr-audit">
            <span class="text-caption text-medium-emphasis">{{ dateTime(e.at) }}</span>
            <span class="font-weight-medium ms-2">{{ e.actorName ?? t('releases.system') }}</span>
            <span> · {{ t(`events.${e.type}`) }}</span>
            <span v-if="e.reason" class="text-medium-emphasis"> — {{ blockedText(e.reason) }}</span>
          </div>
        </v-card-text>
      </v-card>

      <ConfirmDialog
        v-model="confirmOpen"
        :title="t('conflicts.confirmTitle')"
        :text="t('conflicts.confirmText', { iid: r.resolutionMr?.iid ?? '', sha: short(r.headSha), item: r.itemBranch, minutes: RESOLUTION_CONFIRMATION_MINUTES })"
        :confirm-label="t('conflicts.confirmGo')"
        :busy="busy === 'confirm'"
        :error="error"
        confirm-testid="cr-confirm"
        @confirm="confirm"
      />
      <ConfirmDialog
        :model-value="!!reasonOpen"
        :title="reasonOpen === 'manual' ? t('conflicts.manualTitle') : t('conflicts.rejectTitle')"
        :confirm-label="t('conflicts.send')"
        :destructive="reasonOpen === 'reject'"
        :busy="busy === reasonOpen"
        :disabled="!reason.trim()"
        :error="error"
        confirm-testid="cr-reason-send"
        @update:model-value="(v) => { if (!v) reasonOpen = null }"
        @confirm="sendReason"
      >
        <v-textarea v-model="reason" :label="t('conflicts.reason')" rows="2" auto-grow maxlength="1000" density="compact" data-testid="cr-reason-input" />
      </ConfirmDialog>
    </template>
  </div>
</template>

<style scoped>
.cr-intro { max-width: 80ch; }
.cr-grid { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 16px; }
@media (max-width: 960px) { .cr-grid { grid-template-columns: minmax(0, 1fr); gap: 0; } }
.cr-shas { display: flex; flex-wrap: wrap; gap: 4px 16px; }
.cr-file { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; padding: 6px 8px; margin-bottom: 8px; }
.cr-file > summary { cursor: pointer; }
.cr-path { overflow-wrap: anywhere; }
.cr-note { margin: 6px 0; font-size: .875rem; }
.cr-diff { font-size: .75rem; line-height: 1.4; overflow-x: auto; margin: 6px 0 0; padding: 6px; background: rgba(var(--v-theme-on-surface), .04); border-radius: 4px; }
.cr-diff span { display: block; white-space: pre; }
.cr-add { background: rgba(var(--v-theme-success), .14); }
.cr-del { background: rgba(var(--v-theme-error), .14); }
.cr-hunk { color: rgb(var(--v-theme-info)); }
.cr-check > summary { cursor: pointer; font-size: .875rem; }
.cr-output { font-size: .75rem; white-space: pre-wrap; overflow-wrap: anywhere; margin: 4px 0 8px; }
.cr-audit + .cr-audit { margin-top: 6px; }
</style>
