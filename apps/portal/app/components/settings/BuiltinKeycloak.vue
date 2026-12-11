<script setup lang="ts">
import type { BuiltinKeycloakStatus } from '@yoda/shared'

/**
 * System settings → Sign-in, on an install with the built-in Keycloak (install.sh --with-keycloak; operations guide,
 * section 4c): whether sign-in uses it, its issuer, the admin console, and the last time core brought its realm in
 * step with the public URL. Nothing shows without it.
 */
const { t, te } = useI18n()
const api = useApi()
const { dateTime } = useDateFormat()
const status = ref<BuiltinKeycloakStatus | null>(null)

onMounted(async () => {
  try {
    status.value = await api<BuiltinKeycloakStatus>('/admin/keycloak')
  } catch {
    status.value = null
  }
})
</script>

<template>
  <v-alert v-if="status?.available" :type="status.active ? (status.lastSync && !status.lastSync.ok ? 'warning' : 'info') : 'info'" variant="tonal" density="compact" class="mb-4" data-testid="settings-builtin-keycloak">
    <div class="font-weight-medium">{{ status.active ? t('settings.signin.builtin.active') : t('settings.signin.builtin.available') }}</div>
    <div v-if="status.active && status.issuer">{{ t('settings.signin.builtin.issuer', { issuer: status.issuer }) }}</div>
    <div v-if="status.adminConsole">
      {{ t('settings.signin.builtin.console') }} <a :href="status.adminConsole" target="_blank" rel="noopener" class="text-primary">{{ status.adminConsole }}</a>
    </div>
    <div v-if="status.active && status.lastSync" class="text-caption" data-testid="settings-builtin-keycloak-sync">
      {{ status.lastSync.ok ? t('settings.signin.builtin.synced', { at: dateTime(status.lastSync.at) }) : t('settings.signin.builtin.syncFailed', { at: dateTime(status.lastSync.at), code: status.lastSync.code ?? '' }) }}
    </div>
    <div v-for="w in status.active ? (status.lastSync?.warnings ?? []) : []" :key="w" class="text-warning text-body-2 mt-1" data-testid="settings-builtin-keycloak-warning">
      {{ te(`settings.signin.builtin.warn.${w}`) ? t(`settings.signin.builtin.warn.${w}`) : w }}
    </div>
  </v-alert>
</template>
