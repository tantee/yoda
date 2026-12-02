<script setup lang="ts">
import { RUNNER_UPGRADE_COMMAND } from '~/utils/runners'

/** "Update available" on a runner older than core: opens the one-line upgrade to run on that machine. */
defineProps<{ version: string | null; coreVersion: string }>()
const { t } = useI18n()
const copied = ref(false)

async function copy() {
  try {
    await navigator.clipboard.writeText(RUNNER_UPGRADE_COMMAND)
    copied.value = true
  } catch {
    // the command stays visible to copy by hand
  }
}
</script>

<template>
  <v-menu location="bottom start" :close-on-content-click="false" @update:model-value="copied = false">
    <template #activator="{ props: menu }">
      <v-chip v-bind="menu" size="x-small" color="warning" variant="tonal" prepend-icon="mdi-arrow-up-circle-outline" data-testid="runner-outdated">{{ t('runners.upgrade.chip') }}</v-chip>
    </template>
    <v-card max-width="360" class="pa-3" data-testid="runner-upgrade">
      <p class="text-body-2 mb-2">
        {{ version ? t('runners.upgrade.older', { version, core: coreVersion }) : t('runners.upgrade.unknown', { core: coreVersion }) }}
      </p>
      <div class="upgrade__cmd">
        <code data-testid="runner-upgrade-cmd">{{ RUNNER_UPGRADE_COMMAND }}</code>
        <v-btn size="small" variant="text" :icon="copied ? 'mdi-check' : 'mdi-content-copy'" :aria-label="t('runners.copy')" data-testid="runner-upgrade-copy" @click="copy" />
      </div>
      <p class="text-caption text-medium-emphasis mt-2 mb-0">{{ t('runners.upgrade.hint') }}</p>
    </v-card>
  </v-menu>
</template>

<style scoped>
.upgrade__cmd { display: flex; align-items: center; gap: 4px; background: rgba(var(--v-theme-on-surface), .05); border-radius: 6px; padding: 4px 4px 4px 12px; }
.upgrade__cmd code { flex: 1 1 auto; font-size: .8125rem; }
</style>
