<script setup lang="ts">
import type { CodeHostConnection } from '@yoda/shared'
import ReauthDialog from '~/components/settings/ReauthDialog.vue'

/**
 * Where GitHub sends the admin back after they confirm the new App (the manifest flow, §6.2). The code is
 * exchanged by core (once, within GitHub's hour); then the App has to be installed on an organisation or account.
 */
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const state = ref<'working' | 'done' | 'failed'>('working')
const error = ref('')
const result = ref<{ connection: CodeHostConnection; installUrl: string } | null>(null)
const reauth = ref(false)

onMounted(async () => {
  const code = typeof route.query.code === 'string' ? route.query.code : ''
  const st = typeof route.query.state === 'string' ? route.query.state : ''
  if (!code || !st) {
    state.value = 'failed'
    error.value = t('codeHosts.app.missing')
    return
  }
  try {
    result.value = await api<{ connection: CodeHostConnection; installUrl: string }>('/admin/code-hosts/github/manifest/complete', { method: 'POST', body: { code, state: st } })
    state.value = 'done'
  } catch (e) {
    const d = (e as { data?: { error?: string } })?.data?.error
    // After signing in again Keycloak returns here with the same code (valid for an hour).
    if (d === 'reauth_required') reauth.value = true
    state.value = 'failed'
    error.value = d === 'invalid_state' ? t('codeHosts.app.used') : d === 'invalid_settings' ? t('codeHosts.app.expired') : t(errorKey(e))
  }
})
</script>

<template>
  <div class="content reading" data-testid="github-callback">
    <h1 class="text-h6 mb-4">{{ t('codeHosts.app.title') }}</h1>
    <v-card>
      <div class="card-body">
        <div v-if="state === 'working'" class="d-flex align-center ga-3"><v-progress-circular indeterminate size="20" width="2" /> {{ t('codeHosts.app.working') }}</div>
        <template v-else-if="state === 'done' && result">
          <v-alert type="success" variant="tonal" density="compact" class="mb-4" data-testid="github-callback-done">{{ t('codeHosts.app.created', { name: result.connection.name, slug: result.connection.appSlug ?? '' }) }}</v-alert>
          <p class="text-body-2">{{ t('codeHosts.app.installNext') }}</p>
          <div class="d-flex flex-wrap ga-2">
            <v-btn color="primary" variant="flat" :href="result.installUrl" target="_blank" rel="noopener noreferrer" prepend-icon="mdi-download-network-outline" data-testid="github-callback-install">{{ t('codeHosts.app.install') }}</v-btn>
            <v-btn variant="outlined" to="/admin/settings/gitlab">{{ t('codeHosts.app.back') }}</v-btn>
          </div>
        </template>
        <template v-else>
          <v-alert type="error" variant="tonal" density="compact" class="mb-4" data-testid="github-callback-error">{{ error }}</v-alert>
          <v-btn variant="outlined" to="/admin/settings/gitlab">{{ t('codeHosts.app.back') }}</v-btn>
        </template>
      </div>
    </v-card>
    <ReauthDialog v-model="reauth" :stash="null" />
  </div>
</template>
