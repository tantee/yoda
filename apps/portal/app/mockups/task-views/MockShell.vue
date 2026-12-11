<script setup lang="ts">
import type { Me } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { bottomNavFor, initials, navGroupsFor, type HrNav } from '~/utils/nav'
import type { Crumb } from '~/utils/breadcrumbs'

/**
 * The portal shell for the task view mockups (docs/design/task-views-proposal.md): the real rail and breadcrumbs
 * with a sample person, so the screenshots look like the portal without signing in or reading core.
 */
/** `person` and `hr`: another sample person and their บุคลากร menu (the staff directory mockups). */
const props = defineProps<{ crumbs: Crumb[]; requester?: boolean; activePath: string; person?: Me; hr?: HrNav }>()
const { t } = useI18n()
const { width } = useDisplay()
const mobile = computed(() => width.value < 1024)

const me = computed(() => props.person ?? ({ id: 'mock', name: 'สมหญิง ใจดี', isStaff: !props.requester, isAdmin: false } as unknown as Me))
const groups = computed(() => navGroupsFor(me.value, props.hr ?? null))
const bottom = computed(() => bottomNavFor(me.value))
const counts = { todo: 4, chat: 0, discussions: 1, answers: props.requester ? 1 : 0 } as never
</script>

<template>
  <v-navigation-drawer v-if="!mobile" :model-value="true" permanent>
    <AppRail :groups="groups" :path="activePath" :counts="counts" :requester="requester" org-line="ฝ่ายเทคโนโลยีสารสนเทศ" />
  </v-navigation-drawer>
  <v-app-bar>
    <div class="mock-bar">
      <v-btn v-if="mobile" icon="mdi-menu" variant="text" class="ml-n2" aria-label="เมนู" />
      <AppBreadcrumbs :items="crumbs" :compact="mobile" />
      <v-btn icon="mdi-magnify" variant="text" aria-label="ค้นหา" />
      <v-btn icon variant="text" aria-label="การแจ้งเตือน">
        <v-badge content="2" color="error"><v-icon icon="mdi-bell-outline" /></v-badge>
      </v-btn>
      <v-avatar color="primary" size="32" class="text-body-2">{{ requester ? 'วร' : person ? initials(person.displayName) : 'สญ' }}</v-avatar>
    </div>
  </v-app-bar>
  <v-main>
    <v-container fluid class="mock-content"><slot /></v-container>
  </v-main>
  <v-bottom-navigation v-if="mobile" grow height="64" class="mock-bottom" :model-value="0">
    <v-btn v-for="(i, n) in bottom" :key="i.key" :active="n === 0" color="primary">
      <v-icon :icon="i.icon" />
      <span>{{ t(i.key) }}</span>
    </v-btn>
  </v-bottom-navigation>
</template>

<style scoped>
.mock-bar { display: flex; align-items: center; gap: 12px; width: 100%; height: 100%; padding: 0 24px; min-width: 0; }
.mock-content { padding: 24px; max-width: 1600px; }
@media (max-width: 1023px) {
  .mock-bar { gap: 4px; padding: 0 8px 0 16px; }
  .mock-content { padding: 16px 16px 96px; }
}
.mock-bottom :deep(.v-btn) { font-size: 12px; min-width: 0; }
</style>
