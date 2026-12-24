<script setup lang="ts">
import type { OpsWindow } from '@yoda/shared'
import { opsErrorText } from '~/utils/infraOps'

/**
 * Maintenance windows of server operations (phase 3, §8.3): when plans on production and shared hosts (and on hosts
 * a window names, by environment or group tag) may run, Bangkok time. Everyone on staff sees them; admins and infra
 * operators add and remove them. A group (tag) window replaces the environment's windows for its hosts.
 */
const { t, te } = useI18n()
const api = useApi()
const data = ref<{ windows: OpsWindow[]; canManage: boolean } | null>(null)
const loadError = ref<unknown>(null)
const addOpen = ref(false)
const busy = ref(false)
const error = ref('')
const DAYS = [1, 2, 3, 4, 5, 6, 7]
const form = reactive({ scope: 'environment' as 'environment' | 'tag', environment: 'prod', tag: '', days: [7] as number[], start: '06:00', end: '09:00', note: '' })

async function load() {
  try {
    data.value = await api<{ windows: OpsWindow[]; canManage: boolean }>('/infra/ops/windows')
    loadError.value = null
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)

async function act(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    await load()
    return true
  } catch (e) {
    error.value = opsErrorText(e, t, te)
    return false
  } finally {
    busy.value = false
  }
}
async function add() {
  const body = { environment: form.scope === 'environment' ? form.environment : null, tag: form.scope === 'tag' ? form.tag.trim() : null, days: form.days, start: form.start, end: form.end, note: form.note.trim() }
  if (await act(() => api('/infra/ops/windows', { method: 'POST', body }))) addOpen.value = false
}
const remove = (id: string) => act(() => api(`/infra/ops/windows/${id}`, { method: 'DELETE' }))
const dayNames = (days: number[]) => (days.length === 7 ? t('infra.ops.window.everyDay') : days.map((d) => t(`infra.ops.window.day.${d}`)).join(' '))
const valid = computed(() => form.days.length > 0 && /^\d\d:\d\d$/.test(form.start) && /^\d\d:\d\d$/.test(form.end) && form.end > form.start && (form.scope === 'environment' ? !!form.environment : !!form.tag.trim()))
</script>

<template>
  <v-card class="mb-4" data-testid="ops-windows">
    <v-card-title class="d-flex align-center text-subtitle-1">
      <v-icon icon="mdi-calendar-clock-outline" size="20" class="mr-2" aria-hidden="true" />
      {{ t('infra.ops.window.title') }}
      <v-spacer />
      <v-btn v-if="data?.canManage" size="small" variant="tonal" prepend-icon="mdi-plus" data-testid="ops-window-add" @click="addOpen = true">{{ t('infra.ops.window.add') }}</v-btn>
    </v-card-title>
    <v-card-text>
      <div class="text-caption text-medium-emphasis mb-2">{{ t('infra.ops.window.intro') }}</div>
      <div v-if="loadError && !data" class="text-caption text-error">{{ t('infra.ssh.card.loadFailed') }}</div>
      <v-progress-linear v-else-if="!data" indeterminate />
      <div v-else-if="!data.windows.length" class="text-caption text-warning" data-testid="ops-windows-empty">{{ t('infra.ops.window.none') }}</div>
      <v-table v-else density="compact" data-testid="ops-windows-table">
        <thead>
          <tr>
            <th>{{ t('infra.ops.window.scope') }}</th>
            <th>{{ t('infra.ops.window.days') }}</th>
            <th>{{ t('infra.ops.window.time') }}</th>
            <th>{{ t('infra.ops.window.note') }}</th>
            <th v-if="data.canManage" />
          </tr>
        </thead>
        <tbody>
          <tr v-for="w in data.windows" :key="w.id">
            <td>
              <v-chip v-if="w.environment" size="x-small" variant="tonal">{{ w.environment }}</v-chip>
              <v-chip v-else size="x-small" variant="outlined" color="primary">{{ w.tag }}</v-chip>
            </td>
            <td>{{ dayNames(w.days) }}</td>
            <td class="tabular-nums">{{ w.start }}–{{ w.end }}</td>
            <td class="text-medium-emphasis">{{ w.note }}</td>
            <td v-if="data.canManage" class="text-right">
              <v-btn icon="mdi-delete-outline" size="x-small" variant="text" :aria-label="t('infra.ops.window.remove')" :disabled="busy" @click="remove(w.id)" />
            </td>
          </tr>
        </tbody>
      </v-table>
      <v-alert v-if="error && !addOpen" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>
    </v-card-text>

    <AppDialog v-model="addOpen" :title="t('infra.ops.window.add')" size="form" :busy="busy">
      <v-btn-toggle v-model="form.scope" mandatory density="compact" class="mb-3" color="primary">
        <v-btn value="environment">{{ t('infra.ops.window.byEnvironment') }}</v-btn>
        <v-btn value="tag">{{ t('infra.ops.window.byGroup') }}</v-btn>
      </v-btn-toggle>
      <v-select v-if="form.scope === 'environment'" v-model="form.environment" :items="['prod', 'shared', 'preview', 'test', 'dev']" :label="t('infra.ops.window.environment')" />
      <v-text-field v-else v-model="form.tag" :label="t('infra.ops.window.tag')" placeholder="group:pacs" :hint="t('infra.ops.window.tagHint')" persistent-hint />
      <div class="text-caption mt-2">{{ t('infra.ops.window.days') }}</div>
      <v-chip-group v-model="form.days" multiple column selected-class="text-primary">
        <v-chip v-for="d in DAYS" :key="d" :value="d" size="small" filter variant="outlined">{{ t(`infra.ops.window.day.${d}`) }}</v-chip>
      </v-chip-group>
      <div class="d-flex ga-2">
        <v-text-field v-model="form.start" type="time" :label="t('infra.ops.window.start')" />
        <v-text-field v-model="form.end" type="time" :label="t('infra.ops.window.end')" />
      </div>
      <div class="text-caption text-medium-emphasis mt-1 mb-2">{{ t('infra.ops.window.bangkok') }}</div>
      <v-text-field v-model="form.note" :label="t('infra.ops.window.note')" maxlength="200" />
      <v-alert v-if="error" type="error" variant="tonal" density="compact">{{ error }}</v-alert>
      <template #actions>
        <v-btn variant="text" @click="addOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :disabled="!valid" :loading="busy" data-testid="ops-window-save" @click="add">{{ t('infra.ops.window.add') }}</v-btn>
      </template>
    </AppDialog>
  </v-card>
</template>
