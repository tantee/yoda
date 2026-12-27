<script setup lang="ts">
import type { CodeHostConnection, SettingsTestResult } from '@yoda/shared'
import { computed, ref, useI18n, watch } from '#imports'
import { errorKey } from '~/utils/errors'
import { HOST_STATE_COLOR, hostState } from '~/utils/codeHosts'
import ConfirmDialog from '../ConfirmDialog.vue'
import CodeHostDialog from './CodeHostDialog.vue'
import GitHubAppDialog from './GitHubAppDialog.vue'
import CopyField from './CopyField.vue'
import ReauthDialog from './ReauthDialog.vue'
import TestResult from './TestResult.vue'

/**
 * System settings › Code hosts (docs/design/code-hosts-proposal.md §6.1, phase 1: GitLab): every connection with
 * its status, test, webhook URL and secret state, default and enabled flags. The first GitLab (migrated from 1.8)
 * keeps its URL, token and webhook secret in the GitLab settings below this list.
 */
const props = defineProps<{ refresh: number; webhookUrl: (path: string) => string }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const api = useApi()
const { relative } = useDateFormat()

const hosts = ref<CodeHostConnection[] | null>(null)
const failure = ref<unknown>(null)
const error = ref('')
const open = ref<string | null>(null)
const tests = ref<Record<string, SettingsTestResult>>({})
const testing = ref<string | null>(null)
const busy = ref<string | null>(null)
const editing = ref<CodeHostConnection | null>(null)
const dialog = ref(false)
const addType = ref<'gitlab' | 'github'>('gitlab')
const appDialog = ref(false)
const removing = ref<CodeHostConnection | null>(null)
const reauth = ref(false)

async function load() {
  try {
    hosts.value = await api<CodeHostConnection[]>('/admin/code-hosts')
    failure.value = null
  } catch (e) {
    failure.value = e
  }
}
watch(() => props.refresh, load, { immediate: true })

const several = computed(() => (hosts.value?.length ?? 0) > 1)
const code = (e: unknown) => (e as { data?: { error?: string; reason?: string } })?.data

function add(type: 'gitlab' | 'github') {
  editing.value = null
  addType.value = type
  dialog.value = true
}
const refreshInstallations = (c: CodeHostConnection) => act(c, () => api(`/admin/code-hosts/${c.id}/installations/refresh`, { method: 'POST' }))
const installUrl = (c: CodeHostConnection) => `https://github.com/apps/${encodeURIComponent(c.appSlug ?? '')}/installations/new`
/** Shown under the name: what kind of credential it is. */
const credentialLabel = (c: CodeHostConnection) => t(`codeHosts.credential.${c.credentialType}`)
function edit(c: CodeHostConnection) {
  editing.value = c
  dialog.value = true
}
async function saved() {
  await load()
  emit('changed')
}

async function test(c: CodeHostConnection) {
  testing.value = c.id
  error.value = ''
  try {
    tests.value = { ...tests.value, [c.id]: await api<SettingsTestResult>('/admin/code-hosts/test', { method: 'POST', body: { id: c.id } }) }
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    testing.value = null
  }
}

async function act(c: CodeHostConnection, fn: () => Promise<unknown>) {
  busy.value = c.id
  error.value = ''
  try {
    await fn()
    await load()
    emit('changed')
  } catch (e) {
    const d = code(e)
    if (d?.error === 'reauth_required') reauth.value = true
    else if (d?.error === 'connection_in_use') error.value = t(d.reason === 'legacy' ? 'codeHosts.inUseLegacy' : 'codeHosts.inUse')
    else if (d?.error === 'invalid_state') error.value = t('codeHosts.dialog.stale')
    else error.value = t(errorKey(e))
  } finally {
    busy.value = null
  }
}

const setDefault = (c: CodeHostConnection) => act(c, () => api(`/admin/code-hosts/${c.id}/default`, { method: 'POST' }))
const setEnabled = (c: CodeHostConnection, enabled: boolean) =>
  act(c, () => api(`/admin/code-hosts/${c.id}`, { method: 'PATCH', body: { version: c.version, enabled } }))
async function remove() {
  const c = removing.value
  if (!c) return
  await act(c, () => api(`/admin/code-hosts/${c.id}`, { method: 'DELETE' }))
  removing.value = null
}
</script>

<template>
  <v-card class="mb-4" data-testid="code-hosts">
    <div class="card-head">
      <h2>{{ t('codeHosts.title') }} <span v-if="hosts" class="count-pill ml-1">{{ hosts.length }}</span></h2>
      <v-menu location="bottom end">
        <template #activator="{ props: p }">
          <v-btn v-bind="p" color="primary" variant="flat" size="small" prepend-icon="mdi-plus" append-icon="mdi-menu-down" data-testid="code-host-add">{{ t('codeHosts.addHost') }}</v-btn>
        </template>
        <v-list density="compact" data-testid="code-host-add-menu">
          <v-list-item prepend-icon="mdi-gitlab" :title="t('codeHosts.add')" :subtitle="t('codeHosts.addGitLabHint')" data-testid="code-host-add-gitlab" @click="add('gitlab')" />
          <v-list-item prepend-icon="mdi-github" :title="t('codeHosts.addApp')" :subtitle="t('codeHosts.addAppHint')" data-testid="code-host-add-app" @click="appDialog = true" />
          <v-list-item prepend-icon="mdi-key-variant" :title="t('codeHosts.addToken')" :subtitle="t('codeHosts.addTokenHint')" data-testid="code-host-add-github" @click="add('github')" />
        </v-list>
      </v-menu>
    </div>
    <ErrorState v-if="failure && !hosts" :error="failure" data-testid="code-hosts-error" @retry="load" />
    <SkeletonList v-else-if="!hosts" :rows="2" quiet />
    <template v-else>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="ma-4 mb-0" data-testid="code-hosts-action-error">{{ error }}</v-alert>
      <p v-if="!hosts.length" class="card-body text-medium-emphasis mb-0" data-testid="code-hosts-empty">{{ t('codeHosts.empty') }}</p>
      <ul v-else class="host-list">
        <li v-for="c in hosts" :key="c.id" class="host" :data-testid="`code-host-${c.slug}`">
          <v-icon :icon="c.type === 'github' ? 'mdi-github' : 'mdi-gitlab'" size="28" class="host__icon" aria-hidden="true" />
          <div class="host__main">
            <div class="host__name">
              <span class="font-weight-medium">{{ c.name }}</span>
              <v-icon v-if="c.isDefault" icon="mdi-star" size="16" color="warning" :aria-label="t('codeHosts.default')" :title="t('codeHosts.default')" />
              <v-chip v-if="c.legacy" size="x-small" variant="tonal" color="warning" label>{{ t('codeHosts.legacy') }}</v-chip>
              <v-chip size="x-small" variant="tonal" :color="HOST_STATE_COLOR[hostState(c)]" label data-testid="code-host-state">{{ t(`codeHosts.state.${hostState(c)}`) }}</v-chip>
            </div>
            <div class="host__meta text-caption text-medium-emphasis">
              <code>{{ c.baseUrl ?? '—' }}</code>
              <span>{{ c.slug }}</span>
              <span data-testid="code-host-credential">{{ credentialLabel(c) }}<template v-if="c.appSlug"> · {{ c.appSlug }}</template></span>
              <span v-if="c.scopeLabel">{{ c.scopeLabel }}</span>
              <span><v-icon icon="mdi-source-repository" size="14" aria-hidden="true" /> {{ t('codeHosts.repos', { n: c.repoCount }) }}</span>
              <span>
                <v-icon icon="mdi-webhook" size="14" aria-hidden="true" />
                {{ c.lastWebhookAt ? t('codeHosts.lastWebhook', { when: relative(c.lastWebhookAt) }) : t('codeHosts.noWebhook') }}
              </span>
              <span v-if="c.botLogin"><v-icon icon="mdi-robot-outline" size="14" aria-hidden="true" /> {{ c.botLogin }}</span>
            </div>
            <div class="host__actions">
              <v-btn size="small" variant="text" color="primary" prepend-icon="mdi-connection" :loading="testing === c.id" :data-testid="`code-host-test-${c.slug}`" @click="test(c)">{{ t('codeHosts.test') }}</v-btn>
              <v-btn size="small" variant="text" color="primary" prepend-icon="mdi-webhook" :data-testid="`code-host-webhook-${c.slug}`" @click="open = open === c.id ? null : c.id">{{ t('codeHosts.webhook') }}</v-btn>
              <v-btn v-if="!c.legacy" size="small" variant="text" color="primary" prepend-icon="mdi-pencil-outline" :data-testid="`code-host-edit-${c.slug}`" @click="edit(c)">{{ t('codeHosts.edit') }}</v-btn>
              <v-btn v-if="!c.isDefault && several" size="small" variant="text" prepend-icon="mdi-star-outline" :loading="busy === c.id" @click="setDefault(c)">{{ t('codeHosts.makeDefault') }}</v-btn>
              <v-btn size="small" variant="text" :loading="busy === c.id" :data-testid="`code-host-enable-${c.slug}`" @click="setEnabled(c, !c.enabled)">{{ t(c.enabled ? 'codeHosts.disable' : 'codeHosts.enable') }}</v-btn>
              <v-btn v-if="!c.legacy" size="small" variant="text" color="error" prepend-icon="mdi-delete-outline" :disabled="c.repoCount > 0" :title="c.repoCount > 0 ? t('codeHosts.inUse') : undefined" @click="removing = c">{{ t('codeHosts.remove') }}</v-btn>
            </div>
            <!-- 1.128.5: without a webhook Yoda asks the host by itself, later. -->
            <p v-if="c.enabled && !c.lastWebhookAt && c.repoCount > 0" class="text-caption text-warning mt-1 mb-0" :data-testid="`code-host-no-webhook-${c.slug}`">{{ t('codeHosts.noWebhookHint') }}</p>
            <p v-if="c.legacy" class="text-caption text-medium-emphasis mt-1 mb-0">{{ t('codeHosts.legacyHint') }}</p>
            <div v-if="c.credentialType === 'app'" class="host__installs" :data-testid="`code-host-installs-${c.slug}`">
              <div v-for="i in c.installations" :key="i.id" class="host__install">
                <v-icon :icon="i.accountType === 'Organization' ? 'mdi-domain' : 'mdi-account-outline'" size="16" aria-hidden="true" />
                <strong>{{ i.accountLogin }}</strong>
                <span class="text-caption text-medium-emphasis grow">{{ t(i.repositorySelection === 'all' ? 'codeHosts.installAll' : 'codeHosts.installSelected') }}</span>
                <v-chip size="x-small" variant="tonal" :color="i.suspended ? 'warning' : 'success'" label>{{ t(i.suspended ? 'codeHosts.installSuspended' : 'codeHosts.installActive') }}</v-chip>
              </div>
              <p v-if="!c.installations.length" class="text-caption text-medium-emphasis mb-0 px-2 py-1">{{ t('codeHosts.noInstalls') }}</p>
              <div class="host__install">
                <v-btn size="small" variant="text" color="primary" prepend-icon="mdi-plus" :href="installUrl(c)" target="_blank" rel="noopener noreferrer" :data-testid="`code-host-install-${c.slug}`">{{ t('codeHosts.installMore') }}</v-btn>
                <span class="grow" />
                <v-btn size="small" variant="text" prepend-icon="mdi-refresh" :loading="busy === c.id" :data-testid="`code-host-refresh-${c.slug}`" @click="refreshInstallations(c)">{{ t('codeHosts.refresh') }}</v-btn>
              </div>
            </div>
            <TestResult v-if="tests[c.id]" :result="tests[c.id]!" class="mt-2" />
            <div v-if="open === c.id" class="host__webhook" :data-testid="`code-host-webhook-panel-${c.slug}`">
              <CopyField :label="t('codeHosts.webhookUrl')" :value="webhookUrl(c.webhookPath)" :testid="`code-host-webhook-url-${c.slug}`" />
              <p v-if="c.legacyWebhookPath" class="text-caption text-medium-emphasis mt-1 mb-0">{{ t('codeHosts.legacyWebhook', { url: webhookUrl(c.legacyWebhookPath) }) }}</p>
              <p class="text-body-2 mt-3 mb-1">
                {{ t('codeHosts.secretState') }}:
                <strong>{{ c.webhookSecretSet ? t('codeHosts.secretSet') : t('codeHosts.secretMissing') }}</strong>
                <span v-if="!c.legacy && c.webhookSecretSet" class="text-medium-emphasis"> · {{ t('codeHosts.secretHint') }}</span>
              </p>
              <p v-if="c.credentialType === 'app'" class="text-body-2 mb-0">{{ t('codeHosts.appWebhook') }}</p>
              <ol v-else-if="c.type === 'github'" class="webhook-steps text-body-2">
                <li v-for="n in 4" :key="n">{{ t(`codeHosts.githubSteps.${n}`) }}</li>
              </ol>
              <ol v-else class="webhook-steps text-body-2">
                <li v-for="n in 4" :key="n">{{ t(`codeHosts.steps.${n}`) }}</li>
              </ol>
            </div>
          </div>
        </li>
      </ul>
    </template>

    <CodeHostDialog v-model="dialog" :connection="editing" :type="addType" @saved="saved" @reauth="dialog = false; reauth = true" />
    <GitHubAppDialog v-model="appDialog" @reauth="appDialog = false; reauth = true" />
    <ConfirmDialog
      :model-value="removing !== null"
      :title="t('codeHosts.removeTitle', { name: removing?.name ?? '' })"
      :text="t('codeHosts.removeText')"
      :confirm-label="t('codeHosts.remove')"
      destructive
      :busy="busy !== null"
      @update:model-value="v => { if (!v) removing = null }"
      @confirm="remove"
    />
    <ReauthDialog v-model="reauth" :stash="null" />
  </v-card>
</template>

<style scoped>
.host-list { list-style: none; margin: 0; padding: 0; }
.host { display: grid; grid-template-columns: 36px minmax(0, 1fr); gap: 12px; padding: 12px 16px; }
.host + .host { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.host__icon { margin-top: 2px; }
.host__name { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.host__meta { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 2px; overflow-wrap: anywhere; }
.host__actions { display: flex; flex-wrap: wrap; gap: 4px; margin: 4px 0 0 -8px; }
.host__webhook { margin-top: 8px; padding: 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.webhook-steps { margin: 4px 0 0; padding-left: 20px; }
.host__installs { margin-top: 8px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; }
.host__install { display: flex; align-items: center; gap: 8px; padding: 4px 8px; font-size: .875rem; }
.host__install + .host__install { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.host__install .grow { flex: 1; }
</style>
