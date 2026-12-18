<script setup lang="ts">
import type { AgentPrototypeScreen } from '@yoda/shared'

/**
 * A UI mockup's clickable prototype (1.100.1), opened from the mockup viewer ("เปิดต้นแบบ") in a new tab: one screen of
 * the task's prototype zip at a time in the design workspace's sandboxed frame (opaque origin, Yoda's CSP and script
 * only, so the runner's page cannot reach the portal). Links between its pages move to the other screen; the screen
 * list and the desktop / phone toggle sit on top. `?screen=<key>&device=desktop|phone`.
 */
definePageMeta({ crumbs: [{ key: 'nav.projects', to: '/projects' }, { key: 'agentTasks.mockup.prototype.crumb' }] })
const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const api = useApi()
/** Only a task id goes into the API path (security review of PR #199, L2): a decoded `%2F` cannot reach another route. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const id = String(route.params.id ?? '')
const validId = UUID.test(id)

const data = ref<AgentPrototypeScreen | null>(null)
const loading = ref(false)
const error = ref('')
const screen = computed(() => (typeof route.query.screen === 'string' ? route.query.screen : null))
const device = computed<'desktop' | 'phone'>(() => (route.query.device === 'phone' ? 'phone' : 'desktop'))
const current = computed(() => data.value?.screens.find((s) => s.key === data.value?.key) ?? null)
const index = computed(() => (data.value ? data.value.screens.findIndex((s) => s.key === data.value!.key) : -1))
useHead(() => ({ title: current.value ? `${current.value.title} · ${t('agentTasks.mockup.prototype.crumb')}` : t('agentTasks.mockup.prototype.crumb') }))

function errorText(e: unknown): string {
  const x = e as { statusCode?: number; status?: number; data?: { reason?: string } }
  const status = x.statusCode ?? x.status
  if (status === 404) return t('agentTasks.mockup.prototype.notFound')
  if (status === 429) return t('agentTasks.mockup.prototype.busy')
  if (x.data?.reason && ['mock_too_large', 'mock_too_complex', 'mock_timeout'].includes(x.data.reason)) return t('agentTasks.mockup.prototype.tooBig')
  return t('errors.generic')
}

async function load() {
  if (!validId) {
    error.value = t('agentTasks.mockup.prototype.notFound')
    return
  }
  loading.value = true
  error.value = ''
  try {
    data.value = await api<AgentPrototypeScreen>(`/agent-tasks/${encodeURIComponent(id)}/prototype`, { query: screen.value ? { screen: screen.value } : {} })
  } catch (e) {
    error.value = errorText(e)
  } finally {
    loading.value = false
  }
}
watch(screen, () => { void load() }, { immediate: true })

const show = (key: string, how: 'push' | 'replace' = 'push') => router[how]({ query: { ...route.query, screen: key } })
const setDevice = (d: 'desktop' | 'phone' | null) => { if (d) void router.replace({ query: { ...route.query, device: d } }) }
/** A click-through in the page: `S-<n>`, the n-th screen of the list. */
function onGoto(key: string) {
  const n = Number(/^S-(\d+)$/.exec(key)?.[1] ?? 0)
  const target = data.value?.screens[n - 1]
  if (target) void show(target.key)
}
</script>

<template>
  <div class="proto" data-testid="prototype-page">
    <PageHeader :title="current?.title ?? t('agentTasks.mockup.prototype.crumb')">
      <template #context>
        <v-icon icon="mdi-gesture-tap" size="16" aria-hidden="true" />{{ t('agentTasks.mockup.prototype.context') }}
      </template>
      <template #actions>
        <v-select
          v-if="data && data.screens.length > 1"
          :model-value="data.key"
          :items="data.screens.map((s, i) => ({ title: `${i + 1}. ${s.title}`, value: s.key }))"
          :label="t('agentTasks.mockup.prototype.screen')"
          density="compact"
          hide-details
          variant="outlined"
          class="proto__select"
          data-testid="prototype-screen"
          @update:model-value="(k: string) => show(k)"
        />
        <v-btn-group v-if="data && data.screens.length > 1" density="compact" variant="outlined" divided>
          <v-btn icon="mdi-chevron-left" :disabled="index <= 0" :aria-label="t('agentTasks.mockup.viewer.previous')" @click="show(data.screens[index - 1]!.key)" />
          <v-btn icon="mdi-chevron-right" :disabled="index >= data.screens.length - 1" :aria-label="t('agentTasks.mockup.viewer.next')" @click="show(data.screens[index + 1]!.key)" />
        </v-btn-group>
        <v-btn-toggle :model-value="device" mandatory density="compact" variant="outlined" divided color="primary" :aria-label="t('agentTasks.mockup.viewer.device')" @update:model-value="setDevice">
          <v-btn value="desktop" prepend-icon="mdi-monitor" size="small" data-testid="prototype-desktop">{{ t('agentTasks.mockup.viewer.desktop') }}</v-btn>
          <v-btn value="phone" prepend-icon="mdi-cellphone" size="small" data-testid="prototype-phone">{{ t('agentTasks.mockup.viewer.phone') }}</v-btn>
        </v-btn-toggle>
      </template>
      <template #meta>{{ t('agentTasks.mockup.prototype.note') }}</template>
    </PageHeader>

    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="prototype-error">
      {{ error }}
      <template #append><v-btn variant="text" size="small" @click="load">{{ t('agentTasks.mockup.prototype.retry') }}</v-btn></template>
    </v-alert>
    <div class="proto__stage" :class="`proto__stage--${device}`">
      <WorkspaceMockFrame
        v-if="data || loading"
        :doc="loading ? null : data?.doc ?? null"
        :device="device"
        :state="null"
        :pins="[]"
        :pin-mode="false"
        :title="current?.title ?? ''"
        @goto="onGoto"
      />
    </div>
  </div>
</template>

<style scoped>
.proto__select { min-width: 260px; max-width: 360px; }
.proto__stage { padding: 16px; border-radius: 8px; background: #E8ECF1; }
.proto__stage--phone :deep(.ws-frame) { max-width: 412px; margin: 0 auto; }
</style>
