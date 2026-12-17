<script setup lang="ts">
import type { DirectorySaveResult, DirectorySyncResult, DirectoryTestResult, DirectoryView } from '@yoda/shared'
import { computed, onMounted, reactive, ref, useApi, useDateFormat, useI18n, watch } from '#imports'
import { EMPLOYEE_ID_DEFAULT, SYNC_CHOICES, SYNC_DEFAULT, directoryBody, directoryCodeKey, directoryDirty, directoryFailure, directoryFieldKey, bindDnSuggestions, directoryForm, directoryIssue, employeeIdSourceChange, isCleartext, isLdaps, switchVendor } from '~/utils/directory'
import ConfirmDialog from '../ConfirmDialog.vue'

/**
 * System settings → Sign-in → Directory (AD/LDAP): the built-in Keycloak's LDAP provider, set up here instead of the
 * Keycloak admin console (docs/operations.md, section 4c; core: keycloak/directory.ts). Keycloak keeps the settings
 * and the bind password; the card reads them back. Edit mode is always read-only. Test connection and Test sign-in
 * go through Keycloak; Save needs a recent sign-in (the parent opens the re-authentication dialog on `reauth`).
 * With an organisation's own Keycloak it only says the directory is set up there. `initial` is for mockups.
 */
const props = defineProps<{ initial?: DirectoryView }>()
const emit = defineEmits<{ reauth: []; saved: [] }>()
const { t } = useI18n()
const api = useApi()
const { dateTime, date } = useDateFormat()

const view = ref<DirectoryView | null>(props.initial ?? null)
const loadFailed = ref(false)
const form = reactive(directoryForm(view.value))
const busy = ref<string | null>(null)
const testResult = ref<DirectoryTestResult | null>(null)
const notice = ref<{ type: 'success' | 'warning' | 'error' | 'info'; text: string } | null>(null)
const syncResult = ref<DirectorySyncResult | null>(null)
const showPassword = ref(false)
const restartOpen = ref(false)
const offOpen = ref(false)
const offMode = ref<'keep_users' | 'remove_users'>('keep_users')
const caRemoveOpen = ref(false)
/** The employee-ID source change waiting for the admin's confirmation, with the links it puts in question (M2). */
const employeeConfirm = ref<{ links: number } | null>(null)

async function load() {
  loadFailed.value = false
  try {
    view.value = await api<DirectoryView>('/admin/keycloak/directory')
    Object.assign(form, directoryForm(view.value))
  } catch {
    loadFailed.value = true
  }
}
onMounted(() => {
  if (!props.initial) void load()
})

const provider = computed(() => view.value?.provider ?? null)
const dirty = computed(() => directoryDirty(form, view.value))
const issue = computed(() => directoryIssue(form, view.value))
// A bare sign-in name as the bind DN: offer AD's two forms of it (1.90.2).
const bindSuggest = computed(() => bindDnSuggestions(form))
const ldaps = computed(() => isLdaps(form.connectionUrl))
watch(ldaps, v => { if (v) form.startTls = false })
watch(() => [form.connectionUrl, form.bindDn, form.bindPassword, form.startTls, form.vendor], () => (testResult.value = null))
const optionalStaff = ref(!!form.staffGroupDn)
const optionalEmployee = ref(!!form.employeeIdAttribute)
watch(view, () => {
  optionalStaff.value = !!provider.value?.staffGroupDn
  optionalEmployee.value = !!provider.value?.employeeIdAttribute
})
watch(optionalEmployee, on => { if (on && !form.employeeIdAttribute) form.employeeIdAttribute = EMPLOYEE_ID_DEFAULT; if (!on) form.employeeIdAttribute = '' })
// Turning import at first sign-in only off offers a period (never "none": that is the switch on).
watch(() => form.importOnSignIn, on => { if (!on && !form.changedSyncMinutes) form.changedSyncMinutes = SYNC_DEFAULT })
watch(optionalStaff, on => { if (!on) { form.staffGroupDn = ''; form.removeDefaultGroup = false } })

const syncItems = computed(() => SYNC_CHOICES.map(m => ({ value: m, title: t('settings.directory.syncEvery', { n: m >= 60 ? m / 60 : m, unit: m >= 60 ? t('settings.directory.hours') : t('settings.directory.minutes') }) })))
const scopeItems = computed(() => [
  { value: 'subtree', title: t('settings.directory.scopeSubtree') },
  { value: 'one', title: t('settings.directory.scopeOne') },
])
const state = computed(() => (!provider.value ? 'none' : provider.value.enabled ? 'on' : 'off'))
const defaultGroupsOther = computed(() => (view.value?.defaultGroups ?? []).filter(g => g !== provider.value?.staffGroupPath))

function fail(e: unknown) {
  const f = directoryFailure(e)
  if (f.reauth) {
    emit('reauth')
    return
  }
  // The server saw a change of the employee-ID source this form did not (another admin meanwhile): confirm it.
  if (f.code === 'employee_id_confirm') {
    employeeConfirm.value = { links: f.count ?? view.value?.employeeIdLinks ?? 0 }
    return
  }
  notice.value = { type: 'error', text: t(directoryCodeKey(f.code), { minutes: Math.max(1, Math.ceil((f.retryAfter ?? 60) / 60)), field: f.field ? t(directoryFieldKey(f.field)) : '', detail: f.detail ?? '' }) }
}

async function runTest(action: 'connection' | 'bind') {
  notice.value = null
  if (action === 'bind' && bindSuggest.value) {
    testResult.value = null
    notice.value = { type: 'error', text: t('settings.directory.bindDnBare', bindSuggest.value) }
    return
  }
  busy.value = action
  try {
    const b = directoryBody(form)
    testResult.value = await api<DirectoryTestResult>('/admin/keycloak/directory/test', {
      method: 'POST',
      body: { action, vendor: b.vendor, connectionUrl: b.connectionUrl, startTls: b.startTls, bindDn: b.bindDn, ...(b.bindPassword ? { bindPassword: b.bindPassword } : {}) },
    })
  } catch (e) {
    fail(e)
  } finally {
    busy.value = null
  }
}

function showWarnings(r: DirectorySaveResult, okKey: string) {
  view.value = r.view
  Object.assign(form, directoryForm(r.view))
  notice.value = r.warnings.length
    ? { type: 'warning', text: r.warnings.map(w => t(directoryCodeKey(w), { group: r.view.staffGroup })).join(' ') }
    : { type: 'success', text: t(okKey) }
  emit('saved')
}

// Only an explicit true confirms (1.90.2): a click handler bound as `@click="save"` passed the click event here, which
// skipped the employee-ID confirmation and sent the event as confirmEmployeeIdChange (refused by core's schema).
async function save(confirmed: boolean = false) {
  if (issue.value) return
  if (confirmed !== true && employeeIdSourceChange(form, view.value)) {
    employeeConfirm.value = { links: view.value?.employeeIdLinks ?? 0 }
    return
  }
  busy.value = 'save'
  notice.value = null
  try {
    showWarnings(await api<DirectorySaveResult>('/admin/keycloak/directory', { method: 'PUT', body: directoryBody(form, confirmed === true) }), 'settings.directory.saved')
    employeeConfirm.value = null
  } catch (e) {
    fail(e)
  } finally {
    busy.value = null
  }
}
const employeeTo = computed(() => form.employeeIdAttribute.trim())

async function sync(kind: 'full' | 'changed') {
  busy.value = `sync-${kind}`
  notice.value = null
  try {
    syncResult.value = await api<DirectorySyncResult>('/admin/keycloak/directory/sync', { method: 'POST', body: { kind } })
    if (view.value) view.value = { ...view.value, lastSync: syncResult.value }
  } catch (e) {
    fail(e)
  } finally {
    busy.value = null
  }
}

async function setState(mode: 'disable' | 'enable' | 'keep_users' | 'remove_users') {
  busy.value = mode
  notice.value = null
  try {
    showWarnings(await api<DirectorySaveResult>('/admin/keycloak/directory/state', { method: 'POST', body: { mode } }), `settings.directory.done.${mode}`)
    offOpen.value = false
  } catch (e) {
    fail(e)
  } finally {
    busy.value = null
  }
}

async function caCall(method: 'POST' | 'DELETE', path: string, body?: object) {
  busy.value = path
  notice.value = null
  try {
    view.value = await api<DirectoryView>(`/admin/keycloak/directory/${path}`, { method, ...(body ? { body } : {}) })
    restartOpen.value = false
    caRemoveOpen.value = false
  } catch (e) {
    fail(e)
  } finally {
    busy.value = null
  }
}

async function uploadCa(files: File | File[] | null | undefined) {
  const f = Array.isArray(files) ? files[0] : files
  if (!f) return
  // A CA certificate is a few KiB; anything over 64 KiB is not one.
  if (f.size > 65_536) {
    notice.value = { type: 'error', text: t('settings.directory.code.ca_not_pem') }
    return
  }
  await caCall('POST', 'ca', { pem: await f.text() })
}

const lastSyncLine = computed(() => {
  const s = view.value?.lastSync
  if (!s) return null
  const counts = t('settings.directory.counts', { added: s.added, updated: s.updated, removed: s.removed, failed: s.failed })
  return s.ok ? `${t(`settings.directory.syncKind.${s.kind}`)} · ${dateTime(s.at)} · ${counts}` : `${t(`settings.directory.syncKind.${s.kind}`)} · ${dateTime(s.at)} · ${t(directoryCodeKey(s.code))}`
})
</script>

<template>
  <v-card class="directory-card" data-testid="directory-ldap">
    <div class="card-head">
      <h2 class="d-flex align-center ga-2"><v-icon icon="mdi-account-group-outline" size="20" aria-hidden="true" />{{ t('settings.directory.title') }}</h2>
      <v-chip
        v-if="view?.available && view.reachable"
        size="small"
        variant="tonal"
        :color="state === 'on' ? 'success' : state === 'off' ? 'warning' : undefined"
        :prepend-icon="state === 'on' ? 'mdi-check-circle-outline' : state === 'off' ? 'mdi-pause-circle-outline' : 'mdi-minus-circle-outline'"
        data-testid="directory-state"
        :data-state="state"
      >{{ t(`settings.directory.state.${state}`) }}</v-chip>
    </div>
    <div class="card-body">
      <v-progress-linear v-if="!view && !loadFailed" indeterminate color="primary" />
      <v-alert v-if="loadFailed" type="warning" variant="tonal" density="compact">
        {{ t('settings.directory.loadFailed') }}
        <template #append><v-btn variant="text" size="small" @click="load">{{ t('settings.directory.retry') }}</v-btn></template>
      </v-alert>

      <p v-if="view && !view.available" class="setting-meta mb-0" data-testid="directory-own-keycloak">{{ t('settings.directory.ownKeycloak') }}</p>

      <template v-if="view?.available">
        <p class="setting-meta mt-0 mb-4">{{ t('settings.directory.lead') }}</p>
        <v-alert v-if="!view.reachable" type="warning" variant="tonal" density="compact" class="mb-4" data-testid="directory-unreachable">
          {{ t('settings.directory.unreachable', { code: view.error ?? '' }) }}
          <template #append><v-btn variant="text" size="small" @click="load">{{ t('settings.directory.retry') }}</v-btn></template>
        </v-alert>
        <v-alert v-if="view.otherProviders.length" type="info" variant="tonal" density="compact" class="mb-4">
          {{ t('settings.directory.others', { names: view.otherProviders.join(', ') }) }}
        </v-alert>

        <template v-if="view.reachable">
          <!-- Connection -->
          <div class="setup-label">{{ t('settings.directory.vendor') }}</div>
          <v-btn-toggle :model-value="form.vendor" mandatory density="comfortable" variant="outlined" divided color="primary" class="mb-4" data-testid="directory-vendor" @update:model-value="(v: 'ad' | 'other') => switchVendor(form, v)">
            <v-btn value="ad" prepend-icon="mdi-microsoft-windows">{{ t('settings.directory.vendorAd') }}</v-btn>
            <v-btn value="other" prepend-icon="mdi-folder-account-outline">{{ t('settings.directory.vendorOther') }}</v-btn>
          </v-btn-toggle>

          <div class="dir-grid">
            <v-text-field v-model="form.connectionUrl" :label="t('settings.directory.url')" placeholder="ldaps://dc01.example.org:636" prepend-inner-icon="mdi-server-network" spellcheck="false" autocomplete="off" :hint="t('settings.directory.urlHelp')" persistent-hint data-testid="directory-url" />
            <v-switch v-model="form.startTls" :disabled="ldaps" :label="t('settings.directory.startTls')" color="primary" inset hide-details="auto" :hint="ldaps ? t('settings.directory.startTlsLdaps') : t('settings.directory.startTlsHelp')" persistent-hint data-testid="directory-starttls" />
            <v-alert v-if="isCleartext(form) && form.connectionUrl.trim()" type="warning" variant="tonal" density="compact" class="dir-wide" data-testid="directory-cleartext">{{ t('settings.directory.cleartext') }}</v-alert>
            <v-text-field v-model="form.bindDn" :label="t('settings.directory.bindDn')" placeholder="CN=yoda-bind,OU=Service Accounts,DC=example,DC=org" spellcheck="false" autocomplete="off" :hint="t('settings.directory.bindDnHelp')" persistent-hint data-testid="directory-bind-dn" />
            <v-alert v-if="bindSuggest" type="info" variant="tonal" density="compact" class="dir-wide" data-testid="directory-bind-dn-bare">
              {{ t('settings.directory.bindDnBare', bindSuggest) }}
              <div class="d-flex flex-wrap ga-2 mt-2">
                <v-btn size="small" variant="outlined" data-testid="directory-bind-dn-use-upn" @click="form.bindDn = bindSuggest.upn">{{ bindSuggest.upn }}</v-btn>
                <v-btn size="small" variant="outlined" data-testid="directory-bind-dn-use-downlevel" @click="form.bindDn = bindSuggest.downLevel">{{ bindSuggest.downLevel }}</v-btn>
              </div>
            </v-alert>
            <v-text-field
              v-model="form.bindPassword"
              :label="t('settings.directory.bindPassword')"
              :type="showPassword ? 'text' : 'password'"
              :append-inner-icon="showPassword ? 'mdi-eye-off-outline' : 'mdi-eye-outline'"
              :placeholder="provider?.bindPasswordSet ? '••••••••' : ''"
              persistent-placeholder
              autocomplete="new-password"
              :hint="provider?.bindPasswordSet ? t('settings.directory.passwordSet') : t('settings.directory.passwordHelp')"
              persistent-hint
              data-testid="directory-bind-password"
              @click:append-inner="showPassword = !showPassword"
            >
              <template v-if="provider?.bindPasswordSet" #prepend-inner><v-icon icon="mdi-lock-check-outline" size="18" color="success" :aria-label="t('settings.directory.passwordSetShort')" /></template>
            </v-text-field>
          </div>

          <div class="d-flex flex-wrap ga-2 mt-4">
            <v-btn variant="tonal" prepend-icon="mdi-lan-connect" :loading="busy === 'connection'" :disabled="!!busy || !form.connectionUrl" data-testid="directory-test-connection" @click="runTest('connection')">{{ t('settings.directory.testConnection') }}</v-btn>
            <v-btn variant="tonal" prepend-icon="mdi-account-key-outline" :loading="busy === 'bind'" :disabled="!!busy || !form.connectionUrl || !form.bindDn" data-testid="directory-test-bind" @click="runTest('bind')">{{ t('settings.directory.testBind') }}</v-btn>
          </div>
          <v-alert v-if="testResult" :type="testResult.ok ? 'success' : 'error'" variant="tonal" density="compact" class="mt-3" data-testid="directory-test-result" :data-code="testResult.code ?? 'ok'">
            {{ testResult.ok ? t(`settings.directory.testOk.${testResult.action}`) : t(directoryCodeKey(testResult.code)) }}
          </v-alert>

          <v-divider class="my-5" />

          <!-- Users -->
          <div class="dir-grid">
            <v-text-field v-model="form.usersDn" :label="t('settings.directory.usersDn')" placeholder="OU=Staff,DC=example,DC=org" spellcheck="false" autocomplete="off" :hint="t('settings.directory.usersDnHelp')" persistent-hint data-testid="directory-users-dn" />
            <v-text-field v-model="form.usernameAttribute" :label="t('settings.directory.usernameAttribute')" spellcheck="false" autocomplete="off" :hint="t('settings.directory.usernameAttributeHelp')" persistent-hint data-testid="directory-username-attr" />
            <v-select v-model="form.searchScope" :items="scopeItems" :label="t('settings.directory.scope')" :hint="t('settings.directory.scopeHelp')" persistent-hint data-testid="directory-scope" />
            <v-text-field v-model="form.userFilter" :label="t('settings.directory.filter')" placeholder="(memberOf=CN=Yoda Users,OU=Groups,DC=example,DC=org)" spellcheck="false" autocomplete="off" :hint="t('settings.directory.filterHelp')" persistent-hint data-testid="directory-filter" />
          </div>
          <!-- Who is imported, and when (1.91.1) -->
          <v-switch v-model="form.importOnSignIn" :label="t('settings.directory.importOnSignIn')" color="primary" inset density="compact" class="mt-4" :hint="t('settings.directory.importOnSignInHelp')" persistent-hint data-testid="directory-import-on-signin" />
          <div v-if="!form.importOnSignIn" class="dir-optional" data-testid="directory-auto-sync">
            <v-select v-model="form.changedSyncMinutes" :items="syncItems" :label="t('settings.directory.changedSync')" :hint="t('settings.directory.changedSyncHelp')" persistent-hint data-testid="directory-sync-period" />
            <v-alert type="warning" variant="tonal" density="compact" class="mt-3" data-testid="directory-auto-sync-warn">{{ t('settings.directory.autoSyncWarn') }}</v-alert>
          </div>
          <p class="setting-meta mt-3 mb-0"><v-icon icon="mdi-lock-outline" size="14" aria-hidden="true" /> {{ t('settings.directory.readOnly') }}</p>

          <v-divider class="my-5" />

          <!-- Optional: staff by AD group, employee ID -->
          <v-switch v-model="optionalStaff" :label="t('settings.directory.staffByGroup')" color="primary" inset hide-details density="compact" data-testid="directory-staff-toggle" />
          <div v-if="optionalStaff" class="dir-optional" data-testid="directory-staff">
            <v-text-field v-model="form.staffGroupDn" :label="t('settings.directory.groupDn')" placeholder="CN=Yoda Staff,OU=Groups,DC=example,DC=org" spellcheck="false" autocomplete="off" :hint="t('settings.directory.groupDnHelp')" persistent-hint data-testid="directory-group-dn" />
            <p v-if="provider?.staffGroupPath" class="setting-meta mt-2 mb-0">{{ t('settings.directory.groupPath', { path: provider.staffGroupPath, staff: view.staffGroup }) }}</p>
            <v-alert v-if="view.staffGroupLocked" type="info" variant="tonal" density="compact" class="mt-2">{{ t('settings.directory.staffLocked') }}</v-alert>
            <v-checkbox v-if="defaultGroupsOther.length" v-model="form.removeDefaultGroup" density="compact" hide-details class="mt-2" data-testid="directory-remove-default">
              <template #label>{{ t('settings.directory.removeDefault', { groups: defaultGroupsOther.join(', ') }) }}</template>
            </v-checkbox>
            <p class="setting-meta mt-1 mb-0">{{ t('settings.directory.staffWarn') }}</p>
          </div>

          <v-switch v-model="optionalEmployee" :label="t('settings.directory.employeeId')" color="primary" inset hide-details density="compact" class="mt-3" data-testid="directory-employee-toggle" />
          <div v-if="optionalEmployee" class="dir-optional" data-testid="directory-employee">
            <v-text-field v-model="form.employeeIdAttribute" :label="t('settings.directory.employeeIdAttribute')" spellcheck="false" autocomplete="off" :hint="t('settings.directory.employeeIdHelp')" persistent-hint data-testid="directory-employee-attr" />
            <p class="setting-meta mt-2 mb-0"><v-icon icon="mdi-shield-alert-outline" size="x-small" aria-hidden="true" /> {{ t('settings.directory.employeeIdSafe') }}</p>
            <v-alert v-if="view.claimLinksHeldSince" type="info" variant="tonal" density="compact" class="mt-3" data-testid="directory-claims-held">
              {{ t('settings.directory.claimsHeld', { at: dateTime(view.claimLinksHeldSince) }) }}
            </v-alert>
          </div>

          <div class="d-flex flex-wrap align-center ga-3 mt-5">
            <v-btn color="primary" prepend-icon="mdi-content-save-outline" :loading="busy === 'save'" :disabled="!!busy || !dirty || !!issue" data-testid="directory-save" @click="save()">{{ t('settings.directory.save') }}</v-btn>
            <span v-if="dirty && issue" class="setting-meta">{{ t(issue) }}</span>
          </div>
          <v-alert v-if="notice" :type="notice.type" variant="tonal" density="compact" class="mt-3" data-testid="directory-notice">{{ notice.text }}</v-alert>

          <!-- Sync -->
          <template v-if="provider">
            <v-divider class="my-5" />
            <div class="setup-label">{{ t('settings.directory.syncTitle') }}</div>
            <div class="d-flex flex-wrap ga-2">
              <v-btn variant="tonal" prepend-icon="mdi-account-sync-outline" :loading="busy === 'sync-full'" :disabled="!!busy || !provider.enabled" data-testid="directory-sync-full" @click="sync('full')">{{ t('settings.directory.syncFull') }}</v-btn>
              <v-btn variant="tonal" prepend-icon="mdi-update" :loading="busy === 'sync-changed'" :disabled="!!busy || !provider.enabled" data-testid="directory-sync-changed" @click="sync('changed')">{{ t('settings.directory.syncChanged') }}</v-btn>
            </div>
            <p class="setting-meta mt-2 mb-0" data-testid="directory-sync-note">{{ t('settings.directory.syncNote') }}</p>
            <p v-if="lastSyncLine" class="text-body-2 mt-3 mb-0" data-testid="directory-last-sync">
              <v-icon :icon="view.lastSync?.ok ? 'mdi-check-circle-outline' : 'mdi-alert-circle-outline'" :color="view.lastSync?.ok ? 'success' : 'error'" size="16" aria-hidden="true" />
              {{ t('settings.directory.lastSync') }} {{ lastSyncLine }}
            </p>
            <p v-else class="setting-meta mt-3 mb-0">{{ t('settings.directory.neverSynced') }}</p>
            <p v-if="provider.keycloakSyncAt" class="setting-meta mb-0">{{ t('settings.directory.keycloakSync', { at: dateTime(provider.keycloakSyncAt) }) }}</p>
          </template>

          <!-- Internal CA -->
          <v-divider class="my-5" />
          <div class="setup-label">{{ t('settings.directory.caTitle') }}</div>
          <p class="setting-meta mt-0">{{ t('settings.directory.caLead') }}</p>
          <p v-if="!view.ca.available" class="setting-meta">{{ t('settings.directory.caUnavailable') }}</p>
          <template v-else>
            <div v-for="c in view.ca.certs" :key="c.fingerprint256" class="dir-cert" data-testid="directory-ca-cert">
              <v-icon icon="mdi-certificate-outline" size="20" aria-hidden="true" />
              <div class="dir-cert__main">
                <div class="font-weight-medium">{{ c.subject }}</div>
                <div class="text-caption text-medium-emphasis">{{ t('settings.directory.caExpires', { date: date(c.validTo) }) }}</div>
                <code class="dir-fp">SHA-256 {{ c.fingerprint256 }}</code>
              </div>
            </div>
            <div class="d-flex flex-wrap align-center ga-2 mt-2">
              <v-file-input
                :label="view.ca.certs.length ? t('settings.directory.caReplace') : t('settings.directory.caUpload')"
                accept=".pem,.crt,.cer,.txt"
                prepend-icon=""
                prepend-inner-icon="mdi-file-certificate-outline"
                density="compact"
                hide-details
                class="dir-file"
                :disabled="!!busy"
                data-testid="directory-ca-file"
                @update:model-value="uploadCa"
              />
              <v-btn v-if="view.ca.certs.length" variant="text" color="error" prepend-icon="mdi-delete-outline" :disabled="!!busy" data-testid="directory-ca-remove" @click="caRemoveOpen = true">{{ t('settings.directory.caRemove') }}</v-btn>
            </div>
            <v-alert v-if="view.ca.restart === 'needed'" type="warning" variant="tonal" density="compact" class="mt-3" data-testid="directory-restart-needed">
              <div>{{ t('settings.directory.restartNeeded') }}</div>
              <v-btn variant="flat" color="warning" size="small" class="mt-2" prepend-icon="mdi-restart" data-testid="directory-restart" @click="restartOpen = true">{{ t('settings.directory.restart') }}</v-btn>
              <div class="text-caption mt-2">{{ t('settings.directory.restartCommand') }} <code class="dir-cmd">{{ view.ca.command }}</code></div>
            </v-alert>
            <v-alert v-else-if="view.ca.restart === 'requested'" type="info" variant="tonal" density="compact" class="mt-3" data-testid="directory-restart-requested">
              {{ t('settings.directory.restartRequested', { at: dateTime(view.ca.requestedAt) }) }}
            </v-alert>
          </template>

          <!-- Turning it off -->
          <template v-if="provider">
            <v-divider class="my-5" />
            <div class="setup-label">{{ t('settings.directory.offTitle') }}</div>
            <div class="d-flex flex-wrap ga-2">
              <v-btn v-if="provider.enabled" variant="outlined" prepend-icon="mdi-pause-circle-outline" :loading="busy === 'disable'" :disabled="!!busy" data-testid="directory-disable" @click="setState('disable')">{{ t('settings.directory.disable') }}</v-btn>
              <v-btn v-else variant="outlined" color="primary" prepend-icon="mdi-play-circle-outline" :loading="busy === 'enable'" :disabled="!!busy" data-testid="directory-enable" @click="setState('enable')">{{ t('settings.directory.enable') }}</v-btn>
              <v-btn variant="outlined" color="error" prepend-icon="mdi-link-variant-off" :disabled="!!busy" data-testid="directory-remove" @click="offOpen = true">{{ t('settings.directory.remove') }}</v-btn>
            </div>
            <p class="setting-meta mt-2 mb-0">{{ t('settings.directory.disableHelp') }}</p>
          </template>
        </template>
        <p class="setting-meta mt-4 mb-0">{{ t('settings.directory.consoleAlt') }}</p>
      </template>
    </div>

    <ConfirmDialog
      :model-value="!!employeeConfirm"
      :title="t('settings.directory.employeeConfirmTitle')"
      :confirm-label="t('settings.directory.employeeConfirm')"
      :busy="busy === 'save'"
      confirm-testid="directory-employee-confirm"
      @update:model-value="(v: boolean) => { if (!v) employeeConfirm = null }"
      @confirm="save(true)"
    >
      <p class="mb-2" data-testid="directory-employee-change">
        {{ employeeTo ? t('settings.directory.employeeConfirmTo', { attr: employeeTo }) : t('settings.directory.employeeConfirmOff') }}
      </p>
      <v-alert type="warning" variant="tonal" density="compact" class="mb-2" data-testid="directory-employee-links">
        {{ t('settings.directory.employeeConfirmLinks', { n: employeeConfirm?.links ?? 0 }) }}
      </v-alert>
      <p v-if="employeeTo" class="text-body-2 mb-2">{{ t('settings.directory.employeeConfirmHold') }}</p>
      <p class="text-body-2 mb-0">{{ t('settings.directory.employeeIdSafe') }}</p>
    </ConfirmDialog>
    <ConfirmDialog
      v-model="restartOpen"
      :title="t('settings.directory.restartTitle')"
      :text="t('settings.directory.restartText')"
      :confirm-label="t('settings.directory.restart')"
      :busy="busy === 'restart'"
      confirm-testid="directory-restart-confirm"
      @confirm="caCall('POST', 'restart')"
    />
    <ConfirmDialog
      v-model="caRemoveOpen"
      :title="t('settings.directory.caRemoveTitle')"
      :text="t('settings.directory.caRemoveText')"
      :confirm-label="t('settings.directory.caRemove')"
      destructive
      :busy="busy === 'ca'"
      @confirm="caCall('DELETE', 'ca')"
    />
    <ConfirmDialog
      v-model="offOpen"
      :title="t('settings.directory.removeTitle')"
      :confirm-label="t('settings.directory.remove')"
      destructive
      :busy="busy === offMode"
      confirm-testid="directory-remove-confirm"
      @confirm="setState(offMode)"
    >
      <v-alert type="warning" variant="tonal" density="compact" class="mb-3">{{ t('settings.directory.removeWarn') }}</v-alert>
      <v-radio-group v-model="offMode" hide-details data-testid="directory-remove-mode">
        <v-radio value="keep_users" :label="t('settings.directory.keepUsers')" />
        <v-radio value="remove_users" :label="t('settings.directory.removeUsers')" />
      </v-radio-group>
    </ConfirmDialog>
  </v-card>
</template>

<style scoped>
.dir-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px 20px; }
.dir-wide { grid-column: 1 / -1; }
.dir-optional { margin: 8px 0 0 52px; max-width: 640px; }
.dir-cert { display: flex; gap: 12px; align-items: flex-start; padding: 10px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; margin-bottom: 8px; }
.dir-cert__main { min-width: 0; overflow-wrap: anywhere; }
.dir-fp { font-size: .6875rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.dir-cmd { overflow-wrap: anywhere; }
.dir-file { max-width: 360px; min-width: 220px; }
@media (max-width: 760px) {
  .dir-grid { grid-template-columns: minmax(0, 1fr); }
  .dir-optional { margin-left: 0; }
}
</style>
