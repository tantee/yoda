<script setup lang="ts">
import MissingFields from '~/components/MissingFields.vue'
import { missingText } from '~/utils/missingFields'
import type { CredentialScope, InfraCredential, InfraOpsAuditEntry, InfraRunnerKey, InfraSite, InfraSshMe, RemoveRunnerKeyResult, SshJobView } from '@yoda/shared'
import { CREDENTIAL_ICONS, shortFingerprint } from '~/utils/infraSsh'

/**
 * คลังกุญแจเซิร์ฟเวอร์ (server operations over SSH, 1.101.0): the credentials Yoda's infra runners use to reach servers.
 * Values are sealed to the runners of a site; core cannot open them and nobody can view one. Admins and infra operators
 * add, replace, change scope, re-seal and revoke; OPS members see the credentials covering their hosts. Admins pair
 * runners to sites by confirming their key fingerprint. Every action is in the audit log (CSV for change records).
 */
definePageMeta({ crumbs: [{ key: 'nav.infra', to: '/infra' }, { key: 'infra.vault.title' }] })
const { t } = useI18n()
const { dateTime, relative } = useDateFormat()
const api = useApi()
const route = useRoute()
const { downloadPath } = useUpload()
const access = ref<InfraSshMe | null>(null)
const tab = ref<'credentials' | 'sites' | 'audit'>('credentials')
const credentials = ref<InfraCredential[] | null>(null)
const loadError = ref<unknown>(null)
const sites = ref<InfraSite[]>([])
const runnerKeys = ref<InfraRunnerKey[]>([])
const jobs = ref<SshJobView[]>([])
const showRevoked = ref(false)
const busy = ref(false)
const error = ref('')
const selected = ref<InfraCredential | null>(null)
const generateOpen = ref(false)
const importOpen = ref(false)
const replacing = ref<InfraCredential | null>(null)
const revoking = ref<InfraCredential | null>(null)

async function load() {
  try {
    access.value ??= await api<InfraSshMe>('/infra/ssh/me')
    const [c, s] = await Promise.all([api<InfraCredential[]>('/infra/credentials', { query: showRevoked.value ? { revoked: '1' } : {} }), api<InfraSite[]>('/infra/sites').catch(() => [])])
    credentials.value = c
    sites.value = s
    if (selected.value) selected.value = c.find((x) => x.id === selected.value!.id) ?? null
    else if (typeof route.query.credential === 'string') selected.value = c.find((x) => x.id === route.query.credential) ?? null
    loadError.value = null
    if (access.value.canManage) jobs.value = await api<SshJobView[]>('/infra/ssh-jobs').catch(() => [])
    if (access.value.isAdmin) runnerKeys.value = await api<InfraRunnerKey[]>('/infra/runner-keys').catch(() => [])
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)
watch(showRevoked, load)

async function act(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    await load()
  } catch (e) {
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason ? t(`infra.vault.reason.${reason}`, t(errorKey(e))) : t(errorKey(e))
  } finally {
    busy.value = false
  }
}

// --- credential panel ------------------------------------------------------------------------------------------------
const scopeKind = ref<CredentialScope['kind']>('site')
const scopeTags = ref('')
const rotateDays = ref(180)
watch(selected, (c) => {
  scopeKind.value = c?.scope.kind ?? 'site'
  scopeTags.value = c?.scope.kind === 'tags' ? c.scope.tags.join(', ') : ''
  rotateDays.value = c?.rotateDays ?? 180
})
const scopeItems = computed(() => (['site', 'tags', 'hosts'] as const).map((v) => ({ value: v, title: t(`infra.vault.scope.${v}`), props: { disabled: v === 'hosts' && selected.value?.scope.kind !== 'hosts' } })))
function saveScope() {
  const c = selected.value
  if (!c) return
  const scope: CredentialScope | null =
    scopeKind.value === 'site' ? { kind: 'site' } : scopeKind.value === 'tags' ? { kind: 'tags', tags: scopeTags.value.split(/[\s,]+/).filter(Boolean) } : c.scope
  if (scope?.kind === 'tags' && !scope.tags.length) return
  return act(() => api(`/infra/credentials/${c.id}`, { method: 'PATCH', body: { scope, rotateDays: rotateDays.value } }))
}
const revoke = () => act(async () => {
  await api(`/infra/credentials/${revoking.value!.id}/revoke`, { method: 'POST' })
  revoking.value = null
})
const reseal = (siteId: string) => act(() => api(`/infra/sites/${siteId}/reseal`, { method: 'POST' }))
const loginTest = (c: InfraCredential) => act(async () => {
  const servers = await api<{ assetId: string; ready: boolean }[]>('/infra/servers', { query: { siteId: c.siteId } })
  const ids = servers.filter((s) => s.ready).map((s) => s.assetId).slice(0, 50)
  if (!ids.length) throw Object.assign(new Error('none'), { data: { reason: 'no_ready_hosts' } })
  await api('/infra/login-tests', { method: 'POST', body: { assetIds: ids } })
})
const copied = ref(false)
async function copyLine(line: string) {
  await navigator.clipboard.writeText(line)
  copied.value = true
  setTimeout(() => (copied.value = false), 2000)
}
const rotateColor = (s: InfraCredential['rotateState']) => (s === 'overdue' ? 'error' : s === 'due' ? 'warning' : 'success')

// --- sites and runner keys (admins) ------------------------------------------------------------------------------------
const siteOpen = ref(false)
const editingSite = ref<InfraSite | null>(null)
const siteForm = reactive({ name: '', note: '', fromAddresses: '' })
const siteMissing = computed(() => missingText(t, t('infra.vault.sites.name'), siteForm.name))
function openSite(s: InfraSite | null) {
  editingSite.value = s
  siteForm.name = s?.name ?? ''
  siteForm.note = s?.note ?? ''
  siteForm.fromAddresses = s?.fromAddresses.join('\n') ?? ''
  error.value = ''
  siteOpen.value = true
}
const saveSite = () => act(async () => {
  const body = { name: siteForm.name.trim(), note: siteForm.note.trim(), fromAddresses: siteForm.fromAddresses.split(/[\s,]+/).filter(Boolean) }
  if (editingSite.value) await api(`/infra/sites/${editingSite.value.id}`, { method: 'PUT', body })
  else await api('/infra/sites', { method: 'POST', body })
  siteOpen.value = false
})
const confirming = ref<InfraRunnerKey | null>(null)
const confirmForm = reactive({ siteId: null as string | null, fingerprint: '' })
const confirmMissing = computed(() => [...(confirmForm.siteId ? [] : [t('infra.vault.site')]), ...missingText(t, t('infra.vault.sites.typeFingerprint'), confirmForm.fingerprint, 10)])
function openConfirm(k: InfraRunnerKey) {
  confirming.value = k
  confirmForm.siteId = k.siteId ?? (sites.value.length === 1 ? sites.value[0]!.id : null)
  confirmForm.fingerprint = ''
  error.value = ''
}
const confirmKey = () => act(async () => {
  await api(`/infra/runner-keys/${confirming.value!.runnerId}/confirm`, { method: 'POST', body: { siteId: confirmForm.siteId, fingerprint: confirmForm.fingerprint.trim() } })
  confirming.value = null
})
const removingKey = ref<InfraRunnerKey | null>(null)
/** After a runner key leaves its site: the credentials it could open, to rotate (security review of #205, M5). */
const toRotate = ref<{ runnerName: string; rotate: RemoveRunnerKeyResult['rotate'] } | null>(null)
const removeKey = () => act(async () => {
  const k = removingKey.value!
  const r = await api<RemoveRunnerKeyResult>(`/infra/runner-keys/${k.runnerId}/remove`, { method: 'POST' })
  toRotate.value = r.rotate.length ? { runnerName: k.runnerName, rotate: r.rotate } : null
  removingKey.value = null
})
const siteItems = computed(() => sites.value.map((s) => ({ value: s.id, title: s.name })))

// --- audit -------------------------------------------------------------------------------------------------------------
const audit = ref<InfraOpsAuditEntry[] | null>(null)
watch(tab, async (v) => {
  if (v === 'audit' && !audit.value) audit.value = await api<InfraOpsAuditEntry[]>('/infra/ops-audit', { query: { limit: '500' } }).catch(() => [])
})
async function exportCsv() {
  await downloadPath('/infra/ops-audit?format=csv&limit=5000', `server-ops-audit-${new Date().toISOString().slice(0, 10)}.csv`)
}
</script>

<template>
  <div>
    <EmptyState v-if="access && !access.canSeeVault" icon="mdi-lock-outline" :title="t('infra.vault.noAccess')" data-testid="infra-vault-no-access" />
    <template v-else>
      <PageHeader :title="t('infra.vault.title')">
        <template #actions>
          <template v-if="access?.canManage">
            <v-btn color="primary" prepend-icon="mdi-key-plus" data-testid="infra-generate" @click="generateOpen = true">{{ t('infra.vault.generate.title') }}</v-btn>
            <v-btn variant="tonal" prepend-icon="mdi-import" data-testid="infra-import" @click="replacing = null; importOpen = true">{{ t('infra.vault.import.title') }}</v-btn>
          </template>
        </template>
        <template #meta>{{ t('infra.vault.intro') }}</template>
        <template #tabs>
          <v-tabs v-model="tab" density="compact" color="primary" show-arrows>
            <v-tab value="credentials">{{ t('infra.vault.tabs.credentials') }}</v-tab>
            <v-tab v-if="access?.isAdmin" value="sites" data-testid="infra-vault-tab-sites">{{ t('infra.vault.tabs.sites') }}</v-tab>
            <v-tab v-if="access?.canManage" value="audit" data-testid="infra-vault-tab-audit">{{ t('infra.vault.tabs.audit') }}</v-tab>
          </v-tabs>
        </template>
      </PageHeader>
      <v-alert v-if="error && !siteOpen && !confirming" type="error" variant="tonal" class="mb-4" closable @click:close="error = ''">{{ error }}</v-alert>
      <v-alert v-if="runnerKeys.some((k) => k.status === 'pending')" type="warning" variant="tonal" class="mb-4" data-testid="infra-pending-keys">{{ t('infra.vault.sites.pendingKeys') }}</v-alert>
      <v-alert v-if="toRotate" type="warning" variant="tonal" class="mb-4" closable data-testid="infra-rotate-after-remove" @click:close="toRotate = null">
        {{ t('infra.vault.sites.rotateAfterRemove', { name: toRotate.runnerName, n: toRotate.rotate.length }) }}
        <ul class="mt-1 rotate-list">
          <li v-for="c in toRotate.rotate" :key="c.id"><NuxtLink :to="`/infra/vault?credential=${c.id}`" @click="selected = credentials?.find((x) => x.id === c.id) ?? null">{{ c.name }}</NuxtLink></li>
        </ul>
      </v-alert>

      <v-window v-model="tab" :touch="false">
        <v-window-item value="credentials">
          <ErrorState v-if="loadError && !credentials" :error="loadError" @retry="load" />
          <SkeletonList v-else-if="!credentials" :rows="3" />
          <div v-else class="vault-grid">
            <v-card>
              <div class="card-head">
                <h2>{{ t('infra.vault.tabs.credentials') }}</h2>
                <v-switch v-model="showRevoked" density="compact" color="primary" hide-details inset :label="t('infra.vault.showRevoked')" />
              </div>
              <EmptyState v-if="!credentials.length" icon="mdi-key-chain" :title="t('infra.vault.empty')" :text="access?.canManage ? t('infra.vault.emptyHint') : ''" />
              <ul v-else class="cred-list" data-testid="infra-credential-list">
                <li v-for="c in credentials" :key="c.id" class="cred-row" :class="{ 'cred-row--active': selected?.id === c.id }" tabindex="0" role="button" @click="selected = c" @keydown.enter="selected = c">
                  <v-icon :icon="CREDENTIAL_ICONS[c.kind]" size="20" aria-hidden="true" />
                  <div class="cred-row__main">
                    <div class="font-weight-medium">{{ c.name }}</div>
                    <div class="text-caption text-medium-emphasis">
                      {{ c.siteName }} · {{ t(`infra.vault.kind.${c.kind}`) }}<template v-if="c.loginUser"> · {{ c.loginUser }}</template> · {{ t('infra.vault.hosts', { n: c.hostCount }) }}
                    </div>
                  </div>
                  <v-chip v-if="c.status !== 'active'" size="x-small" :color="c.status === 'revoked' ? 'error' : 'info'" variant="tonal">{{ t(`infra.vault.status.${c.status}`) }}</v-chip>
                  <v-chip v-else-if="c.rotateState !== 'ok'" size="x-small" :color="rotateColor(c.rotateState)" variant="tonal">{{ t(`infra.vault.rotate.${c.rotateState}`) }}</v-chip>
                  <v-chip v-if="c.missingSeals.length && c.status === 'active'" size="x-small" color="warning" variant="tonal">{{ t('infra.vault.missingSeals') }}</v-chip>
                </li>
              </ul>
            </v-card>

            <v-card v-if="selected" data-testid="infra-credential-panel">
              <div class="card-head">
                <h2>{{ selected.name }}</h2>
                <v-btn icon="mdi-close" size="small" variant="text" :aria-label="t('common.close')" @click="selected = null" />
              </div>
              <div class="card-body text-body-2">
                <dl class="facts">
                  <dt>{{ t('infra.vault.kindLabel') }}</dt><dd>{{ t(`infra.vault.kind.${selected.kind}`) }} · {{ t(`infra.vault.origin.${selected.origin}`) }}</dd>
                  <dt>{{ t('infra.vault.site') }}</dt><dd>{{ selected.siteName }}</dd>
                  <template v-if="selected.loginUser"><dt>{{ t('infra.vault.loginUser') }}</dt><dd><code>{{ selected.loginUser }}</code></dd></template>
                  <template v-if="selected.kind !== 'sudo'"><dt>{{ t('infra.vault.sudoMode') }}</dt><dd>{{ t(`infra.vault.sudo.${selected.sudoMode}`) }}</dd></template>
                  <template v-if="selected.fingerprint"><dt>{{ t('infra.vault.fingerprint') }}</dt><dd><code>{{ selected.fingerprint }}</code></dd></template>
                  <template v-if="selected.kind !== 'ssh_key'">
                    <dt>{{ t('infra.vault.authorizedHosts') }}</dt>
                    <dd :class="{ 'text-warning': !selected.targets.length }">{{ t('infra.vault.authorizedCount', { n: selected.targets.length }) }}</dd>
                  </template>
                  <dt>{{ t('infra.vault.sealedTo') }}</dt>
                  <dd>
                    <span v-for="s in selected.sealedTo" :key="s.fingerprint" class="mr-2" :title="s.fingerprint">{{ s.runnerName ?? shortFingerprint(s.fingerprint) }}</span>
                    <div v-if="selected.missingSeals.length" class="text-warning">{{ t('infra.vault.notSealedTo', { names: selected.missingSeals.map((m) => m.runnerName).join(', ') }) }}</div>
                  </dd>
                  <dt>{{ t('infra.vault.rotateDue') }}</dt>
                  <dd><v-chip size="x-small" :color="rotateColor(selected.rotateState)" variant="tonal">{{ t(`infra.vault.rotate.${selected.rotateState}`) }}</v-chip> {{ selected.rotateDueAt ? dateTime(selected.rotateDueAt) : '—' }}</dd>
                  <dt>{{ t('infra.vault.lastUsed') }}</dt><dd>{{ selected.lastUsedAt ? `${relative(selected.lastUsedAt)}${selected.lastUsedHost ? ` · ${selected.lastUsedHost}` : ''}` : t('infra.vault.never') }}</dd>
                  <dt>{{ t('infra.vault.created') }}</dt><dd>{{ selected.createdByName ?? '—' }} · {{ dateTime(selected.createdAt) }}</dd>
                </dl>
                <p class="text-caption text-medium-emphasis mt-3">{{ t('infra.vault.noView') }}</p>
                <p v-if="selected.kind === 'password'" class="text-caption text-warning">{{ t('infra.vault.import.passwordNote') }}</p>

                <template v-if="selected.authorizedKeysLine && selected.status === 'active'">
                  <h3 class="text-subtitle-2 mt-3">{{ t('infra.vault.authorizedKeys') }}</h3>
                  <pre class="ak-line">{{ selected.authorizedKeysLine }}</pre>
                  <v-btn size="small" variant="tonal" :prepend-icon="copied ? 'mdi-check' : 'mdi-content-copy'" class="mt-2" @click="copyLine(selected.authorizedKeysLine)">{{ copied ? t('infra.vault.copied') : t('infra.vault.copy') }}</v-btn>
                </template>

                <template v-if="selected.canManage && selected.status === 'active'">
                  <h3 class="text-subtitle-2 mt-4">{{ t('infra.vault.scopeLabel') }}</h3>
                  <v-select v-model="scopeKind" :items="scopeItems" hide-details class="mb-2" />
                  <v-text-field v-if="scopeKind === 'tags'" v-model="scopeTags" :label="t('infra.vault.tags')" hide-details class="mb-2" />
                  <v-text-field v-model.number="rotateDays" type="number" min="7" max="3650" :label="t('infra.vault.rotateDays')" :suffix="t('infra.vault.days')" hide-details class="mb-2 rotate" />
                  <v-btn size="small" color="primary" variant="tonal" :disabled="busy" @click="saveScope">{{ t('common.save') }}</v-btn>
                  <div class="d-flex flex-wrap ga-2 mt-4">
                    <v-btn size="small" variant="tonal" prepend-icon="mdi-login-variant" :disabled="busy" @click="loginTest(selected)">{{ t('infra.vault.loginTest') }}</v-btn>
                    <v-btn v-if="selected.missingSeals.length" size="small" variant="tonal" prepend-icon="mdi-lock-reset" :disabled="busy" @click="reseal(selected.siteId)">{{ t('infra.vault.reseal') }}</v-btn>
                    <v-btn v-if="selected.origin === 'imported'" size="small" variant="tonal" :prepend-icon="selected.kind === 'ssh_key' ? 'mdi-swap-horizontal' : 'mdi-server-security'" :disabled="busy" data-testid="infra-replace" @click="replacing = selected; importOpen = true">{{ selected.kind === 'ssh_key' ? t('infra.vault.replace') : t('infra.vault.authorize') }}</v-btn>
                    <v-btn size="small" variant="text" color="error" prepend-icon="mdi-key-remove" :disabled="busy" data-testid="infra-revoke" @click="revoking = selected">{{ t('infra.vault.revoke') }}</v-btn>
                  </div>
                  <p v-if="selected.origin === 'generated'" class="text-caption text-medium-emphasis mt-2 mb-0">{{ t('infra.vault.rotateGenerated') }}</p>
                </template>
              </div>
            </v-card>
          </div>

          <v-card v-if="jobs.length" class="mt-4">
            <div class="card-head"><h2>{{ t('infra.vault.jobs') }}</h2></div>
            <ul class="plain-list card-body text-body-2">
              <li v-for="j in jobs" :key="j.id">
                {{ t(`infra.ssh.jobKind.${j.kind}`) }} · {{ t(`infra.ssh.jobStatus.${j.status}`) }}<template v-if="j.siteName"> · {{ j.siteName }}</template> · {{ relative(j.createdAt) }}
              </li>
            </ul>
          </v-card>
        </v-window-item>

        <v-window-item v-if="access?.isAdmin" value="sites">
          <v-card class="mb-4">
            <div class="card-head">
              <h2>{{ t('infra.vault.sites.title') }}</h2>
              <v-btn size="small" variant="tonal" prepend-icon="mdi-plus" data-testid="infra-site-add" @click="openSite(null)">{{ t('infra.vault.sites.add') }}</v-btn>
            </div>
            <p v-if="!sites.length" class="card-body text-medium-emphasis text-body-2 mb-0">{{ t('infra.vault.sites.empty') }}</p>
            <ul v-else class="plain-list card-body text-body-2">
              <li v-for="s in sites" :key="s.id" class="d-flex align-center flex-wrap ga-2">
                <div class="flex-grow-1">
                  <strong>{{ s.name }}</strong> · {{ t('infra.vault.hosts', { n: s.hostCount }) }}
                  <div class="text-caption text-medium-emphasis">
                    {{ s.runners.length ? s.runners.map((r) => r.name).join(', ') : t('infra.vault.sites.noRunner') }}
                    <template v-if="s.fromAddresses.length"> · from {{ s.fromAddresses.join(', ') }}</template>
                  </div>
                </div>
                <v-btn size="small" variant="text" prepend-icon="mdi-lock-reset" :disabled="busy || !s.runners.length" @click="reseal(s.id)">{{ t('infra.vault.reseal') }}</v-btn>
                <v-btn size="small" variant="text" prepend-icon="mdi-pencil-outline" @click="openSite(s)">{{ t('infra.sources.edit') }}</v-btn>
              </li>
            </ul>
          </v-card>
          <v-card>
            <div class="card-head"><h2>{{ t('infra.vault.sites.runnerKeys') }}</h2></div>
            <p v-if="!runnerKeys.length" class="card-body text-medium-emphasis text-body-2 mb-0">{{ t('infra.vault.sites.noKeys') }}</p>
            <ul v-else class="plain-list card-body text-body-2" data-testid="infra-runner-keys">
              <li v-for="k in runnerKeys" :key="k.runnerId" class="d-flex align-center flex-wrap ga-2">
                <div class="flex-grow-1">
                  <strong>{{ k.runnerName }}</strong>
                  <v-chip size="x-small" :color="k.status === 'confirmed' ? 'success' : 'warning'" variant="tonal" class="ml-1">{{ t(`infra.vault.sites.keyStatus.${k.status}`) }}</v-chip>
                  <v-chip v-if="!k.sshCapable" size="x-small" variant="tonal" class="ml-1">{{ t('infra.vault.sites.noCapability') }}</v-chip>
                  <!-- A pending key's fingerprint is not shown: the admin reads it on the runner (security review of #205, L3). -->
                  <div class="text-caption text-medium-emphasis"><code v-if="k.status === 'confirmed'">{{ k.fingerprint }}</code><span v-else>{{ t('infra.vault.sites.readOnRunner') }}</span><template v-if="k.siteName"> · {{ k.siteName }}</template><template v-if="k.confirmedByName"> · {{ t('infra.vault.sites.confirmedBy', { name: k.confirmedByName }) }}</template><template v-if="k.confirmedVia === 'pairing'"> ({{ t('infra.vault.sites.viaPairing') }})</template></div>
                  <!-- 1.116.0, the peer invite: the other runners of its site this one does not seal to yet. -->
                  <div v-if="k.peers?.missing.length" class="text-caption text-warning" data-testid="infra-runner-key-peers-missing">{{ t('infra.vault.sites.peersMissing', { names: k.peers.missing.join(', ') }) }}</div>
                  <div v-else-if="k.peers && k.peers.count" class="text-caption text-medium-emphasis">{{ t('infra.vault.sites.peersOk', { n: k.peers.count }) }}</div>
                </div>
                <v-btn v-if="k.status === 'pending'" size="small" color="primary" variant="tonal" data-testid="infra-runner-key-confirm" @click="openConfirm(k)">{{ t('infra.vault.sites.confirm') }}</v-btn>
                <v-btn size="small" variant="text" color="error" @click="removingKey = k">{{ t('infra.vault.sites.removeKey') }}</v-btn>
              </li>
            </ul>
          </v-card>
        </v-window-item>

        <v-window-item v-if="access?.canManage" value="audit">
          <v-card>
            <div class="card-head">
              <h2>{{ t('infra.vault.tabs.audit') }}</h2>
              <v-btn size="small" variant="tonal" prepend-icon="mdi-file-delimited-outline" @click="exportCsv">{{ t('infra.vault.exportCsv') }}</v-btn>
            </div>
            <SkeletonList v-if="!audit" :rows="3" quiet />
            <p v-else-if="!audit.length" class="card-body text-medium-emphasis text-body-2 mb-0">{{ t('infra.vault.auditEmpty') }}</p>
            <ul v-else class="plain-list card-body text-body-2" data-testid="infra-ops-audit">
              <li v-for="a in audit" :key="a.id" class="audit-row">
                <span class="text-caption text-medium-emphasis tabular-nums" :title="dateTime(a.at)">{{ relative(a.at) }}</span>
                <span><strong>{{ a.actorName ?? t(`infra.actor.${a.actorKind}`, a.actorKind) }}</strong> · {{ t(`infra.vault.action.${a.action.replace(/\./g, '_')}`, a.action) }}</span>
                <span class="text-medium-emphasis">{{ [a.credentialName, a.assetName, a.summary].filter(Boolean).join(' · ') }}</span>
              </li>
            </ul>
          </v-card>
        </v-window-item>
      </v-window>
    </template>

    <InfraCredentialGenerateDialog v-model="generateOpen" :sites="sites" @created="load" />
    <InfraCredentialImportDialog v-model="importOpen" :sites="sites" :credentials="credentials ?? []" :replacing="replacing" @saved="(c) => { selected = c; load() }" />

    <ConfirmDialog
      :model-value="!!revoking"
      :title="t('infra.vault.revokeTitle', { name: revoking?.name ?? '' })"
      :text="t('infra.vault.revokeText')"
      :confirm-label="t('infra.vault.revoke')"
      destructive
      :busy="busy"
      @update:model-value="(v) => { if (!v) revoking = null }"
      @confirm="revoke"
    />
    <ConfirmDialog
      :model-value="!!removingKey"
      :title="t('infra.vault.sites.removeKeyTitle', { name: removingKey?.runnerName ?? '' })"
      :text="t('infra.vault.sites.removeKeyText')"
      :confirm-label="t('infra.vault.sites.removeKey')"
      destructive
      :busy="busy"
      @update:model-value="(v) => { if (!v) removingKey = null }"
      @confirm="removeKey"
    />

    <AppDialog v-model="siteOpen" :title="editingSite ? editingSite.name : t('infra.vault.sites.add')" size="form" :busy="busy">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>
      <v-text-field v-model="siteForm.name" :label="t('infra.vault.sites.name')" maxlength="80" />
      <v-textarea v-model="siteForm.fromAddresses" :label="t('infra.vault.sites.fromAddresses')" :hint="t('infra.vault.sites.fromHint')" persistent-hint rows="2" auto-grow spellcheck="false" class="mb-2" />
      <v-textarea v-model="siteForm.note" :label="t('infra.vault.sites.note')" rows="2" auto-grow maxlength="500" />
      <template #start><MissingFields id="infra-site-missing" :items="siteMissing" /></template>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="siteOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :aria-describedby="siteMissing.length ? 'infra-site-missing' : undefined" :disabled="!!siteMissing.length" :loading="busy" data-testid="infra-site-save" @click="saveSite">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog :model-value="!!confirming" :title="t('infra.vault.sites.confirmTitle', { name: confirming?.runnerName ?? '' })" size="form" :busy="busy" @update:model-value="(v) => { if (!v) confirming = null }">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>
      <p class="text-body-2">{{ t('infra.vault.sites.confirmText') }}</p>
      <v-select v-model="confirmForm.siteId" :items="siteItems" :label="t('infra.vault.site')" />
      <v-text-field v-model="confirmForm.fingerprint" :label="t('infra.vault.sites.typeFingerprint')" :hint="t('infra.vault.sites.typeFingerprintHint')" persistent-hint spellcheck="false" autocapitalize="off" data-testid="infra-runner-key-fingerprint" />
      <template #start><MissingFields id="infra-runner-key-missing" :items="confirmMissing" /></template>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="confirming = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :aria-describedby="confirmMissing.length ? 'infra-runner-key-missing' : undefined" :disabled="!!confirmMissing.length" data-testid="infra-runner-key-save" :loading="busy" @click="confirmKey">{{ t('infra.vault.sites.confirm') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>

<style scoped>
.vault-grid { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 16px; align-items: start; }
@media (max-width: 959px) { .vault-grid { grid-template-columns: minmax(0, 1fr); } }
.cred-list { list-style: none; margin: 0; padding: 0; }
.cred-row { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; padding: 10px 16px; cursor: pointer; }
.cred-row + .cred-row { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.cred-row--active { background: rgba(var(--v-theme-primary), 0.08); }
.cred-row__main { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
.facts { display: grid; grid-template-columns: minmax(100px, max-content) minmax(0, 1fr); gap: 6px 16px; margin: 0; }
.facts dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.facts dd { margin: 0; overflow-wrap: anywhere; }
.plain-list { list-style: none; margin: 0; padding-left: 16px; }
.plain-list li + li { margin-top: 8px; }
.ak-line { white-space: pre-wrap; word-break: break-all; font-size: 12px; padding: 8px; border-radius: 6px; background: rgba(var(--v-theme-on-surface), 0.05); margin: 0; }
.audit-row { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; }
.rotate { max-width: 220px; }
.rotate-list { padding-left: 1.2em; margin: 0; }
</style>
