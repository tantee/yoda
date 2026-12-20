<script setup lang="ts">
import type { XpDependencyView } from '@yoda/shared'
import { errorParams } from '~/utils/errors'

/**
 * The delivered card (work across projects §10.4, 1.109.0): in the chat of the person who made the work wait, once
 * the other project delivered. Read live: what was delivered (version, release notes), the work waiting, and
 * เริ่มเฟสต่อ while the phase is still held (the coordinator is off).
 */
const props = defineProps<{ dependencyId: string }>()
const { t } = useI18n()
const api = useApi()
const dep = ref<XpDependencyView | null>(null)
const loadError = ref<unknown>(null)
const busy = ref(false)
const error = ref('')
async function load() {
  try {
    dep.value = await api<XpDependencyView>(`/xp-dependencies/${props.dependencyId}`)
    loadError.value = null
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)
async function resume() {
  busy.value = true
  error.value = ''
  try {
    dep.value = await api<XpDependencyView>(`/xp-dependencies/${props.dependencyId}/resume`, { method: 'POST' })
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="xp-delivered" data-testid="xp-delivered-card">
    <ErrorState v-if="loadError && !dep" :error="loadError" compact @retry="load" />
    <template v-else-if="dep">
      <div class="xp-delivered__row">
        <span class="xp-delivered__icon"><v-icon icon="mdi-package-variant-closed-check" size="18" aria-hidden="true" /></span>
        <div class="xp-delivered__main">
          <div class="xp-delivered__kind">{{ t('xp.delivered.kind') }}</div>
          <div class="xp-delivered__title">{{ t('xp.delivered.title', { project: dep.provider.projectName, title: dep.request.title }) }}</div>
          <div class="text-caption text-medium-emphasis">
            <span v-if="dep.delivered?.version">{{ t('xp.delivered.version', { v: dep.delivered.version }) }} · </span>{{ t('xp.delivered.waiting', { title: dep.waiting.phaseTitle ? `${dep.waiting.title} · ${dep.waiting.phaseTitle}` : dep.waiting.title }) }}
          </div>
        </div>
        <StatusChip kind="xpDependency" :value="dep.state" size="x-small" />
      </div>
      <div v-if="dep.delivered?.notes" class="xp-delivered__notes text-body-2">
        <div class="text-caption text-medium-emphasis">{{ t('xp.delivered.notes') }}</div>
        <MarkdownView :source="dep.delivered.notes" />
      </div>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>
      <div class="xp-delivered__actions">
        <span v-if="dep.held" class="text-caption text-medium-emphasis">{{ t('xp.dep.resumeHelp') }}</span>
        <v-btn :to="`/work-items/${dep.waiting.workItemId}?dependency=${dep.id}`" size="small" variant="tonal" color="primary" data-testid="xp-delivered-open">{{ t('xp.delivered.open') }}</v-btn>
        <v-btn v-if="dep.held && dep.canAct" size="small" variant="flat" color="primary" prepend-icon="mdi-play" :loading="busy" data-testid="xp-delivered-resume" @click="resume">{{ t('xp.dep.resume') }}</v-btn>
      </div>
    </template>
    <SkeletonList v-else :rows="1" quiet />
  </div>
</template>

<style scoped>
.xp-delivered { font-style: normal; text-align: start; }
.xp-delivered__row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.xp-delivered__icon { flex: none; width: 32px; height: 32px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; background: rgb(var(--v-theme-success-soft)); color: rgb(var(--v-theme-success)); }
.xp-delivered__main { flex: 1 1 200px; min-width: 0; }
.xp-delivered__kind { font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.xp-delivered__title { font-weight: 600; overflow-wrap: anywhere; }
.xp-delivered__notes { margin-top: 8px; background: rgb(var(--v-theme-background)); border-radius: 6px; padding: 6px 10px; max-height: 220px; overflow: auto; }
.xp-delivered__actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.xp-delivered__actions > span { flex: 1 1 200px; }
</style>
