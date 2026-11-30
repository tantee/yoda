<script setup lang="ts">
import type { ProxyCertInfo, ProxyHttpsBody, ProxyHttpsResult, ProxyStatus } from '@yoda/shared'
import { PROXY_CERT_MODES } from '@yoda/shared'
import { computed, onMounted, reactive, ref, useI18n, watch } from '#imports'
import { formatDateTime } from '~/utils/dates'
import { PROXY_ROOT_URL, proxyBody, proxyCheckKey, proxyCodeKey, proxyFormDirty, proxyFormFrom, proxyFormIssue, proxyWarningKey, setupError } from '~/utils/setup'

/**
 * Network/HTTPS (docs/operations.md, section 4b): the built-in proxy's public name and certificate, on the setup
 * wizard's organisation step and in System settings. The server address always answers with the internal CA (the
 * wizard and /recovery live there); here the admin sets the name staff open and how its certificate comes:
 * the internal CA (the default), the organisation's certificate and key (checked by core: names, key, expiry), or
 * Let's Encrypt (a name reachable from the internet on 80 and 443, with an email). Test checks without changing
 * anything; Apply puts it live through Caddy and rolls back by itself when the proxy refuses it or the certificate
 * does not answer. The parent gives the calls (`/setup/proxy*` or `/admin/proxy*`).
 */
const props = defineProps<{
  load: () => Promise<ProxyStatus>
  test: (body: ProxyHttpsBody) => Promise<ProxyHttpsResult>
  apply: (body: ProxyHttpsBody) => Promise<ProxyHttpsResult>
  /** The wizard: no Apply button (the step's Next applies), and the setup texts. */
  embedded?: boolean
}>()
const emit = defineEmits<{ applied: [status: ProxyStatus]; status: [status: ProxyStatus]; error: [e: unknown] }>()
const { t, locale } = useI18n()

const status = ref<ProxyStatus | null>(null)
const loadFailed = ref(false)
const form = reactive(proxyFormFrom(null))
const busy = ref<'test' | 'apply' | null>(null)
const result = ref<{ kind: 'test' | 'apply'; r: ProxyHttpsResult } | null>(null)
const error = ref('')
const certName = ref('')
const keyName = ref('')

async function reload() {
  loadFailed.value = false
  try {
    status.value = await props.load()
    Object.assign(form, proxyFormFrom(status.value))
    certName.value = ''
    keyName.value = ''
    emit('status', status.value)
  } catch (e) {
    loadFailed.value = true
    emit('error', e)
  }
}
onMounted(reload)

const isLocked = (env: string) => !!status.value?.locked.includes(env)
const dirty = computed(() => proxyFormDirty(form, status.value))
const issue = computed(() => proxyFormIssue(form, status.value))
watch(() => [form.domain, form.certMode, form.acmeEmail, form.certPem, form.keyPem], () => (result.value = null))

async function readFile(files: File | File[] | null | undefined, into: 'certPem' | 'keyPem') {
  const f = Array.isArray(files) ? files[0] : files
  if (!f) {
    form[into] = ''
    return
  }
  // A certificate chain or a key is a few KiB; anything over 64 KiB is not one.
  if (f.size > 65_536) {
    error.value = t('proxyHttps.fileTooLarge')
    return
  }
  form[into] = await f.text()
  if (into === 'certPem') certName.value = f.name
  else keyName.value = f.name
}

async function run(kind: 'test' | 'apply'): Promise<boolean> {
  if (busy.value || issue.value) return false
  busy.value = kind
  error.value = ''
  try {
    const r = await (kind === 'test' ? props.test : props.apply)(proxyBody(form))
    result.value = { kind, r }
    if (kind === 'apply' && r.status) {
      status.value = r.status
      if (r.ok) {
        Object.assign(form, proxyFormFrom(r.status))
        certName.value = ''
        keyName.value = ''
        emit('applied', r.status)
      }
    }
    return r.ok
  } catch (e) {
    const m = setupError(e)
    error.value = t(m.key, m.named ?? {})
    emit('error', e)
    return false
  } finally {
    busy.value = null
  }
}

/** The wizard's Next: apply when something changed; true when nothing is left to apply. */
async function applyIfDirty(): Promise<boolean> {
  if (!status.value?.enabled || !dirty.value) return true
  return run('apply')
}
defineExpose({ reload, applyIfDirty, dirty, status })

const when = (iso: string) => (iso ? formatDateTime(iso, locale.value) : '—')
const certLine = (c: ProxyCertInfo | null) => (c ? `${c.names.join(', ') || c.subject} · ${t('proxyHttps.issuedBy', { issuer: c.issuer || '—' })} · ${t('proxyHttps.until', { at: when(c.validTo) })}` : '—')
const modeIcon: Record<string, string> = { internal: 'mdi-certificate-outline', files: 'mdi-file-certificate-outline', acme: 'mdi-earth' }
</script>

<template>
  <v-card class="proxy-https" data-testid="proxy-https">
    <div class="card-head">
      <h2 class="d-flex align-center ga-2"><v-icon icon="mdi-shield-lock-outline" size="20" aria-hidden="true" />{{ t('proxyHttps.title') }}</h2>
      <v-chip
        v-if="status"
        size="small"
        variant="tonal"
        :color="status.enabled ? (status.reachable ? 'success' : 'error') : undefined"
        :prepend-icon="status.enabled ? (status.reachable ? 'mdi-lock-check-outline' : 'mdi-lock-alert-outline') : 'mdi-power-plug-off-outline'"
        data-testid="proxy-https-state"
        :data-enabled="status.enabled"
      >{{ status.enabled ? (status.reachable ? t('proxyHttps.on') : t('proxyHttps.unreachable')) : t('proxyHttps.off') }}</v-chip>
    </div>
    <div class="card-body">
      <v-progress-linear v-if="!status && !loadFailed" indeterminate color="primary" />
      <v-alert v-if="loadFailed" type="warning" variant="tonal" density="compact" data-testid="proxy-https-load-failed">
        {{ t('proxyHttps.loadFailed') }}
        <template #append><v-btn variant="text" size="small" @click="reload">{{ t('proxyHttps.retry') }}</v-btn></template>
      </v-alert>

      <template v-if="status && !status.enabled">
        <p class="mb-1">{{ t('proxyHttps.offLead') }}</p>
        <p class="setup-help mb-0">{{ t('proxyHttps.offHow') }} <code>YODA_PROXY_ENABLED=false</code></p>
      </template>

      <template v-if="status && status.enabled">
        <!-- The server address: always the internal CA, whatever is set below. -->
        <section class="proxy-server" data-testid="proxy-https-server">
          <div class="proxy-server__head">
            <v-icon icon="mdi-server-network" size="18" aria-hidden="true" />
            <span class="font-weight-medium">{{ t('proxyHttps.serverTitle') }}</span>
            <code data-testid="proxy-https-server-url">{{ status.serverUrl }}</code>
          </div>
          <p class="setup-help mt-1 mb-2">{{ t('proxyHttps.serverLead') }}{{ status.hostNames.length ? ` ${t('proxyHttps.hostNames', { names: status.hostNames.join(', ') })}` : '' }}</p>
          <div class="proxy-trust">
            <v-btn :href="PROXY_ROOT_URL" variant="tonal" size="small" prepend-icon="mdi-download" download="yoda-root-ca.crt" data-testid="proxy-https-root">{{ t('proxyHttps.rootDownload') }}</v-btn>
            <details class="proxy-trust__how">
              <summary>{{ t('proxyHttps.trustHow') }}</summary>
              <ul class="text-body-2">
                <li>{{ t('proxyHttps.trustWindows') }}</li>
                <li>{{ t('proxyHttps.trustMac') }}</li>
                <li>{{ t('proxyHttps.trustFleet') }}</li>
              </ul>
            </details>
          </div>
          <p v-if="embedded" class="setup-help mb-0" data-testid="proxy-https-warning-note">{{ t('proxyHttps.warningNote') }}</p>
        </section>

        <v-divider class="my-4" />

        <v-text-field
          v-model="form.domain"
          :label="t('proxyHttps.domain')"
          prepend-inner-icon="mdi-web"
          placeholder="portal.example.org"
          spellcheck="false"
          autocomplete="off"
          :disabled="isLocked('YODA_PROXY_DOMAIN')"
          :hint="isLocked('YODA_PROXY_DOMAIN') ? t('proxyHttps.lockedEnv', { name: 'YODA_PROXY_DOMAIN' }) : t('proxyHttps.domainHelp')"
          persistent-hint
          data-testid="proxy-https-domain"
        />

        <div class="setup-label mt-4">{{ t('proxyHttps.mode') }}</div>
        <v-radio-group v-model="form.certMode" :disabled="isLocked('YODA_PROXY_CERT_MODE')" hide-details class="proxy-modes" data-testid="proxy-https-mode">
          <v-radio v-for="m in PROXY_CERT_MODES" :key="m" :value="m" :data-testid="`proxy-https-mode-${m}`">
            <template #label>
              <span class="proxy-mode">
                <v-icon :icon="modeIcon[m]" size="18" aria-hidden="true" />
                <span>
                  <span class="font-weight-medium">{{ t(`proxyHttps.modes.${m}.title`) }}</span><span v-if="m === 'internal'" class="text-medium-emphasis"> · {{ t('proxyHttps.default') }}</span>
                  <span class="d-block text-body-2 text-medium-emphasis">{{ t(`proxyHttps.modes.${m}.help`) }}</span>
                </span>
              </span>
            </template>
          </v-radio>
        </v-radio-group>
        <p v-if="isLocked('YODA_PROXY_CERT_MODE')" class="setup-help">{{ t('proxyHttps.lockedEnv', { name: 'YODA_PROXY_CERT_MODE' }) }}</p>

        <div v-if="form.certMode === 'files'" class="proxy-files mt-3" data-testid="proxy-https-files">
          <p v-if="status.uploaded" class="setup-help mb-2" data-testid="proxy-https-uploaded">{{ t('proxyHttps.uploaded') }} {{ certLine(status.uploaded) }}</p>
          <p v-else-if="status.hostFiles" class="setup-help mb-2">{{ t('proxyHttps.hostFiles') }} <code>proxy/certs/</code></p>
          <div class="setup-grid">
            <v-file-input
              :label="t('proxyHttps.certFile')"
              accept=".pem,.crt,.cer,.txt"
              prepend-icon=""
              prepend-inner-icon="mdi-file-certificate-outline"
              :hint="certName || t('proxyHttps.certHelp')"
              persistent-hint
              show-size
              data-testid="proxy-https-cert"
              @update:model-value="(f: File | File[] | null) => readFile(f, 'certPem')"
            />
            <v-file-input
              :label="t('proxyHttps.keyFile')"
              accept=".pem,.key,.txt"
              prepend-icon=""
              prepend-inner-icon="mdi-key-outline"
              :hint="keyName || t('proxyHttps.keyHelp')"
              persistent-hint
              show-size
              data-testid="proxy-https-key"
              @update:model-value="(f: File | File[] | null) => readFile(f, 'keyPem')"
            />
          </div>
        </div>

        <div v-if="form.certMode === 'acme'" class="mt-3" data-testid="proxy-https-acme">
          <v-alert type="info" variant="tonal" density="compact" class="mb-3" icon="mdi-earth">{{ t('proxyHttps.acmeNote') }}</v-alert>
          <v-text-field
            v-model="form.acmeEmail"
            type="email"
            :label="t('proxyHttps.acmeEmail')"
            prepend-inner-icon="mdi-email-outline"
            :disabled="isLocked('YODA_PROXY_ACME_EMAIL')"
            :hint="isLocked('YODA_PROXY_ACME_EMAIL') ? t('proxyHttps.lockedEnv', { name: 'YODA_PROXY_ACME_EMAIL' }) : t('proxyHttps.acmeEmailHelp')"
            persistent-hint
            data-testid="proxy-https-acme-email"
          />
        </div>

        <p v-if="issue" class="setup-help mt-3" data-testid="proxy-https-issue">{{ t(`proxyHttps.issue.${issue}`) }}</p>

        <div class="proxy-actions mt-4">
          <v-btn variant="tonal" prepend-icon="mdi-check-network-outline" :loading="busy === 'test'" :disabled="!!busy || !!issue" data-testid="proxy-https-test" @click="run('test')">{{ t('proxyHttps.test') }}</v-btn>
          <v-btn v-if="!embedded" color="primary" prepend-icon="mdi-rocket-launch-outline" :loading="busy === 'apply'" :disabled="!!busy || !!issue || !dirty" data-testid="proxy-https-apply" @click="run('apply')">{{ t('proxyHttps.apply') }}</v-btn>
          <span v-if="embedded && dirty" class="setup-help ma-0">{{ t('proxyHttps.appliedOnNext') }}</span>
        </div>
        <p v-if="busy === 'apply' && form.certMode === 'acme'" class="setup-help">{{ t('proxyHttps.acmeWait') }}</p>

        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3" role="alert" data-testid="proxy-https-error">{{ error }}</v-alert>

        <v-alert
          v-if="result"
          :type="result.r.ok ? 'success' : result.r.rolledBack ? 'warning' : 'error'"
          variant="tonal"
          density="compact"
          class="mt-3"
          role="status"
          :data-ok="result.r.ok"
          :data-rolled-back="result.r.rolledBack"
          data-testid="proxy-https-result"
        >
          <div class="font-weight-medium">
            {{ result.kind === 'test' ? (result.r.ok ? t('proxyHttps.testPassed') : t('proxyHttps.testFailed')) : result.r.ok ? t('proxyHttps.applied') : result.r.rolledBack ? t('proxyHttps.rolledBack') : t('proxyHttps.notApplied') }}
          </div>
          <ul class="proxy-checks text-body-2">
            <li v-for="c in result.r.checks" :key="c.id" :data-check="c.id" :data-ok="c.ok">
              <v-icon :icon="c.ok ? (proxyWarningKey(c) ? 'mdi-alert-outline' : 'mdi-check') : 'mdi-close'" size="16" aria-hidden="true" />
              <span>
                <span class="font-weight-medium">{{ t(proxyCheckKey(c.id)) }}</span>
                <span v-if="!c.ok"> · {{ t(proxyCodeKey(c.code), { name: String(c.detail?.name ?? ''), url: String(c.detail?.url ?? '') }) }}</span>
                <span v-else-if="proxyWarningKey(c)"> · {{ t(proxyWarningKey(c)!) }}</span>
              </span>
            </li>
          </ul>
          <div v-if="result.r.certificate" class="text-caption mt-1">{{ certLine(result.r.certificate) }}</div>
        </v-alert>

        <dl v-if="status.domain" class="proxy-facts mt-4" data-testid="proxy-https-current">
          <div>
            <dt>{{ t('proxyHttps.publicUrl') }}</dt>
            <dd><code>{{ status.publicUrl }}</code></dd>
          </div>
          <div>
            <dt>{{ t('proxyHttps.presented') }}</dt>
            <dd data-testid="proxy-https-presented">{{ status.reachable ? certLine(status.certificate) : t(proxyCodeKey(status.error ?? undefined)) }}</dd>
          </div>
        </dl>
        <v-alert v-if="status.invalid.length" type="warning" variant="tonal" density="compact" class="mt-3">{{ t('proxyHttps.invalid', { names: status.invalid.join(', ') }) }}</v-alert>
      </template>
    </div>
  </v-card>
</template>

<style scoped>
.proxy-server__head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.proxy-server__head code { overflow-wrap: anywhere; }
.proxy-trust { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px 16px; }
.proxy-trust__how summary { cursor: pointer; font-size: .875rem; color: rgb(var(--v-theme-primary)); }
.proxy-trust__how ul { margin: 6px 0 0; padding-left: 18px; }
.proxy-modes :deep(.v-selection-control) { align-items: flex-start; margin-bottom: 6px; }
.proxy-mode { display: flex; gap: 8px; align-items: flex-start; padding-top: 6px; }
.proxy-mode .v-icon { margin-top: 2px; }
.proxy-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.proxy-checks { list-style: none; margin: 4px 0 0; padding: 0; display: grid; gap: 2px; }
.proxy-checks li { display: flex; align-items: flex-start; gap: 6px; overflow-wrap: anywhere; }
.proxy-checks .v-icon { margin-top: 2px; flex: none; }
.proxy-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 12px 24px; margin: 0; }
.proxy-facts dt { font-size: .75rem; font-weight: 600; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.proxy-facts dd { margin: 2px 0 0; overflow-wrap: anywhere; }
</style>
