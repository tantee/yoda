<script setup lang="ts">
import { OFFICIAL_EXTENSION_ID, type ExtensionLatest } from '@yoda/shared'
import CopyField from '~/components/settings/CopyField.vue'
import { reporterInstall, storeForcelistEntry } from '~/utils/reporterInstall'

/**
 * Yoda Tester, formerly Yoda Tester (its own rail item, /tester; formerly the Help page, and /help redirects here):
 * the browser extension that files defects of the system under test (plan A12): install, connect, managed install
 * for IT, privacy. Its name lives in one i18n key per language, `tester.name`.
 */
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
// "Install Yoda Tester" (docs/store): the store listing an admin set for this browser, else the zip steps. The
// user agent is read after mount, so the server render and the first client render agree.
const userAgent = ref('')
const install = computed(() => reporterInstall(config.value?.extension, userAgent.value))
const storeName = (store: 'chrome' | 'edge') => t(store === 'chrome' ? 'tester.chromeStore' : 'tester.edgeStore')
const chromeForcelist = computed(() => storeForcelistEntry('chrome', config.value?.extension?.chromeStoreUrl))
const edgeForcelist = computed(() => storeForcelistEntry('edge', config.value?.extension?.edgeStoreUrl))
const keep = (days: number) => (days > 0 ? t('tester.keepDays', { n: days }) : t('tester.keepForever'))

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
  userAgent.value = navigator.userAgent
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
  <div class="tester" data-testid="tester-page">
    <PageHeader :title="t('tester.title')" />
    <v-card class="mb-4" data-testid="tester-page">
      <div class="card-head"><h2>{{ t('tester.cardTitle') }}</h2></div>
      <div class="card-body">
        <p class="text-body-1">{{ t('tester.what') }}</p>
        <v-alert v-if="!enabled" type="info" variant="tonal" class="mb-4" data-testid="tester-disabled">{{ t('tester.disabled') }}</v-alert>
        <template v-else>
          <template v-if="install.kind === 'store'">
            <h3 class="text-subtitle-1 mt-4 mb-2">{{ t('tester.install') }}</h3>
            <div class="d-flex flex-wrap ga-2 align-center" data-testid="tester-store">
              <v-btn color="primary" size="large" :href="install.url" target="_blank" rel="noopener" prepend-icon="mdi-puzzle-plus-outline" append-icon="mdi-open-in-new" data-testid="tester-install-store">
                {{ t('tester.installButton') }}
              </v-btn>
              <v-btn v-if="install.other" variant="text" :href="install.other.url" target="_blank" rel="noopener" append-icon="mdi-open-in-new" data-testid="tester-install-other">
                {{ t('tester.fromStore', { store: storeName(install.other.store) }) }}
              </v-btn>
            </div>
            <p class="text-body-2 mt-2" data-testid="tester-store-text">{{ t('tester.storeText', { store: storeName(install.store) }) }}</p>
          </template>

          <template v-else>
            <h3 class="text-subtitle-1 mt-4 mb-2">{{ t('tester.install') }}</h3>
            <div v-if="latest" class="d-flex flex-wrap ga-2 align-center">
              <v-btn color="primary" :href="latest.zipUrl" prepend-icon="mdi-puzzle-plus-outline" data-testid="tester-download">{{ t('tester.installZip', { v: latest.version }) }}</v-btn>
            </div>
            <p v-else-if="loaded" class="text-body-2 text-medium-emphasis" data-testid="tester-no-download">
              {{ t('tester.notAvailable') }} <code>pnpm --filter @yoda/extension build:zip</code>
            </p>
            <p class="text-body-2 mt-3 mb-2">{{ t('tester.zipIntro') }}</p>
            <ol class="tester__steps text-body-2" data-testid="tester-install">
              <li>{{ t('tester.step1') }}</li>
              <li>{{ t('tester.step2') }} <code>chrome://extensions</code> / <code>edge://extensions</code></li>
              <li>{{ t('tester.step3') }}</li>
              <li>{{ t('tester.step4') }}</li>
            </ol>
          </template>

          <template v-if="latest?.crxUrl && managedId">
            <h3 class="text-subtitle-1 mt-6 mb-2">{{ t('tester.managed') }}</h3>
            <div data-testid="tester-managed">
              <p class="text-body-2 mb-3">{{ t('tester.managedText') }}</p>
              <CopyField :label="t('tester.extensionId')" :value="managedId" testid="tester-managed-id" class="mb-3" />
              <CopyField :label="t('tester.updateUrl')" :value="updateUrl" testid="tester-managed-update-url" class="mb-3" />
              <CopyField v-if="chromeForcelist" :label="t('tester.forcelistChrome')" :value="chromeForcelist" testid="tester-managed-chrome-store" class="mb-3" />
              <CopyField v-if="edgeForcelist" :label="t('tester.forcelistEdge')" :value="edgeForcelist" testid="tester-managed-edge-store" class="mb-3" />
              <label class="setting-label" for="tester-managed-json">{{ t('tester.policyJson') }}</label>
              <pre id="tester-managed-json" class="tester__json text-body-2" data-testid="tester-managed-json">{{ policyJson }}</pre>
              <div class="d-flex flex-wrap ga-2 align-center mt-2">
                <v-btn :variant="jsonCopied ? 'tonal' : 'outlined'" :color="jsonCopied ? 'success' : undefined" :prepend-icon="jsonCopied ? 'mdi-check' : 'mdi-content-copy'" data-testid="tester-managed-json-copy" @click="copyJson">
                  {{ jsonCopied ? t('runners.copied') : t('gitlab.admin.copy') }}
                </v-btn>
                <v-btn variant="text" :href="itGuide" target="_blank" rel="noopener" append-icon="mdi-open-in-new" data-testid="tester-managed-guide">{{ t('tester.itGuide') }}</v-btn>
              </div>
            </div>
          </template>

          <h3 class="text-subtitle-1 mt-6 mb-2">{{ t('tester.connect') }}</h3>
          <p class="text-body-2">{{ t('tester.connectText') }}</p>
          <CopyField :label="t('tester.address')" :value="origin" testid="tester-address" />

          <h3 class="text-subtitle-1 mt-6 mb-2">{{ t('tester.privacy') }}</h3>
          <ul class="tester__steps text-body-2" data-testid="tester-privacy">
            <li>{{ t('tester.noMasking') }}</li>
            <li>{{ t('tester.noAi') }}</li>
            <li>{{ t('tester.retention', { media: keep(mediaDays), logs: keep(logDays) }) }}</li>
            <li>{{ t('tester.production') }}</li>
          </ul>
        </template>
      </div>
    </v-card>
  </div>
</template>

<style scoped>
.tester { max-width: 860px; }
.tester__steps { padding-left: 20px; margin: 0; }
.tester__steps li + li { margin-top: 4px; }
code { overflow-wrap: anywhere; }
.tester__json { margin: 0; padding: 12px; border-radius: 8px; background: rgba(var(--v-theme-on-surface), 0.05); overflow-x: auto; white-space: pre; }
</style>
