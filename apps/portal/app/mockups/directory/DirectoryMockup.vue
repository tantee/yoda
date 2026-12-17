<script setup lang="ts">
import type { DirectoryView } from '@yoda/shared'
import DirectoryLdap from '~/components/settings/DirectoryLdap.vue'
import MockShell from '../task-views/MockShell.vue'

/**
 * 1.88 screenshots: System settings → Sign-in → Directory (AD/LDAP) with sample values. Registered by `nuxt dev` only
 * (nuxt.config.ts): /_mockups/directory/<view>, `connected` (AD with staff by group, employee ID, the internal CA
 * waiting for a restart) or `new` (nothing set up yet). Placeholder names only.
 */
const route = useRoute()
const view = computed(() => String(route.params.view ?? 'connected'))
const CA = { available: true, certs: [], restart: 'none' as const, changedAt: null, requestedAt: null, command: 'docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml restart keycloak' }
const NEW: DirectoryView = { available: true, reachable: true, error: null, provider: null, otherProviders: [], lastSync: null, staffGroup: '/yoda-staff', staffGroupLocked: false, defaultGroups: ['/yoda-staff'], ca: CA, employeeIdLinks: 0, claimLinksHeldSince: null }
const CONNECTED: DirectoryView = {
  ...NEW,
  provider: {
    id: 'mock', enabled: true, bindPasswordSet: true, staffGroupPath: '/Yoda Staff', keycloakSyncAt: '2026-12-15T03:00:00Z',
    vendor: 'ad', connectionUrl: 'ldaps://dc01.hospital.example:636', startTls: false, bindDn: 'CN=yoda-bind,OU=Service Accounts,DC=hospital,DC=example',
    usersDn: 'OU=Staff,DC=hospital,DC=example', usernameAttribute: 'sAMAccountName', searchScope: 'subtree', userFilter: '', importOnSignIn: true, changedSyncMinutes: 0,
    staffGroupDn: 'CN=Yoda Staff,OU=Groups,DC=hospital,DC=example', employeeIdAttribute: 'employeeID',
  },
  staffGroup: '/Yoda Staff',
  defaultGroups: [],
  lastSync: { at: '2026-12-15T02:41:00Z', kind: 'full', ok: true, added: 412, updated: 0, removed: 0, failed: 0, code: null },
  ca: {
    ...CA,
    certs: [{ subject: 'CN=Hospital Example Root CA, O=Hospital Example', issuer: 'CN=Hospital Example Root CA, O=Hospital Example', validFrom: '2024-01-01T00:00:00Z', validTo: '2034-01-01T00:00:00Z', fingerprint256: '3F:A1:9C:42:7B:E0:15:D8:6A:2C:91:44:0B:7E:D3:58:C2:19:A6:F0:4D:83:BE:71:09:5A:E2:6C:3D:B4:87:1F', ca: true }],
    restart: 'needed',
    changedAt: '2026-12-15T03:05:00Z',
  },
}
useHead({ title: `directory ${view.value} · mockup` })
</script>

<template>
  <MockShell :crumbs="[{ label: 'ตั้งค่าระบบ', to: '/' }, { label: 'การเข้าระบบ' }]" active-path="/admin/settings">
    <div class="mock-page">
      <DirectoryLdap :key="view" :initial="view === 'new' ? NEW : CONNECTED" />
    </div>
  </MockShell>
</template>

<style scoped>
.mock-page { max-width: 880px; padding: 16px; }
</style>
