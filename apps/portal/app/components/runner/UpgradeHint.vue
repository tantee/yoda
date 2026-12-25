<script setup lang="ts">
import type { Runner } from '@yoda/shared'
import { newestKnown, upgradeCommand } from '~/utils/runners'

/** "Update available" on a runner behind: opens the one-line upgrade to run on that machine. */
const props = defineProps<{ runner: Runner; coreVersion: string }>()
const infra = computed(() => props.runner.kind === 'infra')
const command = computed(() => upgradeCommand(props.runner))
/** An infra runner with its updater on installs the release by itself. */
const hint = computed(() => (!infra.value ? 'hint' : props.runner.updateState?.auto === 'on' ? 'hintInfraOn' : ['off', 'stopped'].includes(props.runner.updateState?.auto ?? '') ? 'hintInfraOff' : 'hintInfraNone'))
const target = computed(() => newestKnown(props.runner, props.coreVersion))
const { t } = useI18n()
const copied = ref(false)

async function copy() {
  try {
    await navigator.clipboard.writeText(command.value)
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
        {{ !runner.version ? t('runners.upgrade.unknown', { core: coreVersion }) : target === coreVersion ? t('runners.upgrade.older', { version: runner.version, core: coreVersion }) : t('runners.upgrade.olderRelease', { version: runner.version, latest: target }) }}
      </p>
      <div class="upgrade__cmd">
        <code data-testid="runner-upgrade-cmd">{{ command }}</code>
        <v-btn size="small" variant="text" :icon="copied ? 'mdi-check' : 'mdi-content-copy'" :aria-label="t('runners.copy')" data-testid="runner-upgrade-copy" @click="copy" />
      </div>
      <p class="text-caption text-medium-emphasis mt-2 mb-0">{{ t(`runners.upgrade.${hint}`) }}</p>
    </v-card>
  </v-menu>
</template>

<style scoped>
.upgrade__cmd { display: flex; align-items: center; gap: 4px; background: rgba(var(--v-theme-on-surface), .05); border-radius: 6px; padding: 4px 4px 4px 12px; }
.upgrade__cmd code { flex: 1 1 auto; font-size: .8125rem; overflow-wrap: anywhere; }
</style>
