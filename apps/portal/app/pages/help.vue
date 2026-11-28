<script setup lang="ts">
import { OFFICIAL_EXTENSION_ID, type ExtensionLatest } from '@yoda/shared'
import CopyField from '~/components/settings/CopyField.vue'

/** Help: Yoda Reporter, the browser extension that files defects (plan A12): download, install, connect, privacy. */
const { t } = useI18n()
const api = useApi()
const { config } = usePublicConfig()
const latest = ref<ExtensionLatest>(null)
const loaded = ref(false)
// The configured address (org.publicUrl), as the extension and the download links use; this page's as a fallback.
const origin = computed(() => config.value?.extension?.publicUrl || (typeof window === 'undefined' ? '' : window.location.origin))
const enabled = computed(() => config.value?.extension?.enabled !== false)
const mediaDays = computed(() => config.value?.extension?.mediaRetentionDays ?? 180)
const logDays = computed(() => config.value?.extension?.logRetentionDays ?? 90)
const keep = (days: number) => (days > 0 ? t('help.reporter.keepDays', { n: days }) : t('help.reporter.keepForever'))

// Managed install (plan D5): only when core serves the signed CRX and updates.xml (crxUrl is null otherwise, e.g. a
// release made without EXTENSION_CRX_KEY). updates.xml sits next to the download route.
const managedId = OFFICIAL_EXTENSION_ID
const updateUrl = computed(() => latest.value?.crxUrl?.replace(/\/download\/[^/]+$/, '/updates.xml') ?? '')
const policyJson = computed(() =>
  JSON.stringify({ [managedId ?? '']: { installation_mode: 'force_installed', update_url: updateUrl.value, override_update_url: true } }, null, 2),
)
const itGuide = 'https://github.com/tantee/yoda/blob/main/docs/guides/extension-admin.md'
const jsonCopied = ref(false)
async function copyJson() {
  try {
    await navigator.clipboard.writeText(policyJson.value)
    jsonCopied.value = true
  } catch {
    // the JSON stays visible to copy by hand
  }
}

onMounted(async () => {
  try {
    latest.value = enabled.value ? await api<ExtensionLatest>('/extension/latest') : null
  } catch {
    latest.value = null
  } finally {
    loaded.value = true
  }
})
</script>

<template>
  <div class="help" data-testid="help-page">
    <PageHeader :title="t('help.title')" />
    <v-card class="mb-4" data-testid="help-reporter">
      <div class="card-head"><h2>{{ t('help.reporter.title') }}</h2></div>
      <div class="card-body">
        <p class="text-body-1">{{ t('help.reporter.what') }}</p>
        <v-alert v-if="!enabled" type="info" variant="tonal" class="mb-4" data-testid="help-disabled">{{ t('help.reporter.disabled') }}</v-alert>
        <template v-else>
          <h3 class="text-subtitle-1 mt-4 mb-2">{{ t('help.reporter.download') }}</h3>
          <div v-if="latest" class="d-flex flex-wrap ga-2 align-center">
            <v-btn color="primary" :href="latest.zipUrl" prepend-icon="mdi-download" data-testid="help-download">{{ t('help.reporter.downloadZip', { v: latest.version }) }}</v-btn>
          </div>
          <p v-else-if="loaded" class="text-body-2 text-medium-emphasis" data-testid="help-no-download">
            {{ t('help.reporter.notAvailable') }} <code>pnpm --filter @yoda/extension build:zip</code>
          </p>

          <h3 class="text-subtitle-1 mt-6 mb-2">{{ t('help.reporter.install') }}</h3>
          <ol class="help__steps text-body-2" data-testid="help-install">
            <li>{{ t('help.reporter.step1') }}</li>
            <li>{{ t('help.reporter.step2') }} <code>chrome://extensions</code> / <code>edge://extensions</code></li>
            <li>{{ t('help.reporter.step3') }}</li>
            <li>{{ t('help.reporter.step4') }}</li>
          </ol>

          <template v-if="latest?.crxUrl && managedId">
            <h3 class="text-subtitle-1 mt-6 mb-2">{{ t('help.reporter.managed') }}</h3>
            <div data-testid="help-managed">
              <p class="text-body-2 mb-3">{{ t('help.reporter.managedText') }}</p>
              <CopyField :label="t('help.reporter.extensionId')" :value="managedId" testid="help-managed-id" class="mb-3" />
              <CopyField :label="t('help.reporter.updateUrl')" :value="updateUrl" testid="help-managed-update-url" class="mb-3" />
              <label class="setting-label" for="help-managed-json">{{ t('help.reporter.policyJson') }}</label>
              <pre id="help-managed-json" class="help__json text-body-2" data-testid="help-managed-json">{{ policyJson }}</pre>
              <div class="d-flex flex-wrap ga-2 align-center mt-2">
                <v-btn :variant="jsonCopied ? 'tonal' : 'outlined'" :color="jsonCopied ? 'success' : undefined" :prepend-icon="jsonCopied ? 'mdi-check' : 'mdi-content-copy'" data-testid="help-managed-json-copy" @click="copyJson">
                  {{ jsonCopied ? t('runners.copied') : t('gitlab.admin.copy') }}
                </v-btn>
                <v-btn variant="text" :href="itGuide" target="_blank" rel="noopener" append-icon="mdi-open-in-new" data-testid="help-managed-guide">{{ t('help.reporter.itGuide') }}</v-btn>
              </div>
            </div>
          </template>

          <h3 class="text-subtitle-1 mt-6 mb-2">{{ t('help.reporter.connect') }}</h3>
          <p class="text-body-2">{{ t('help.reporter.connectText') }}</p>
          <CopyField :label="t('help.reporter.address')" :value="origin" testid="help-address" />

          <h3 class="text-subtitle-1 mt-6 mb-2">{{ t('help.reporter.privacy') }}</h3>
          <ul class="help__steps text-body-2" data-testid="help-privacy">
            <li>{{ t('help.reporter.noMasking') }}</li>
            <li>{{ t('help.reporter.noAi') }}</li>
            <li>{{ t('help.reporter.retention', { media: keep(mediaDays), logs: keep(logDays) }) }}</li>
            <li>{{ t('help.reporter.production') }}</li>
          </ul>
        </template>
      </div>
    </v-card>
  </div>
</template>

<style scoped>
.help { max-width: 860px; }
.help__steps { padding-left: 20px; margin: 0; }
.help__steps li + li { margin-top: 4px; }
code { overflow-wrap: anywhere; }
.help__json { margin: 0; padding: 12px; border-radius: 8px; background: rgba(var(--v-theme-on-surface), 0.05); overflow-x: auto; white-space: pre; }
</style>
