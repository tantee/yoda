<script setup lang="ts">
import { pairCommands } from '~/utils/runners'

/**
 * A one-time pairing code and the commands that use it. The machine trades the code for its token
 * (`yoda-runner pair`), so nobody copies a token; the code works once, for 15 minutes.
 */
const props = defineProps<{ code: string; expiresAt: string; infra?: 'also' | 'only' }>()
const { t } = useI18n()
const origin = typeof window === 'undefined' ? '' : window.location.origin
const commands = computed(() => pairCommands(origin, props.code))
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  timer = setInterval(() => (now.value = Date.now()), 1000)
})
onBeforeUnmount(() => clearInterval(timer))
const left = computed(() => Math.max(0, Math.floor((Date.parse(props.expiresAt) - now.value) / 1000)))
const expired = computed(() => left.value === 0)
const mmss = computed(() => `${Math.floor(left.value / 60)}:${String(left.value % 60).padStart(2, '0')}`)
const copied = ref('')

async function copy(which: 'install' | 'pair', text: string) {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = which
  } catch {
    // the command stays visible to copy by hand
  }
}
</script>

<template>
  <div class="pairing" data-testid="pairing-code">
    <p class="text-body-2 mb-3">{{ t('runners.pairing.intro') }}</p>
    <div class="pairing__code" :class="{ 'pairing__code--expired': expired }" data-testid="pairing-code-value">{{ code }}</div>
    <p class="text-caption text-medium-emphasis text-center mb-4" data-testid="pairing-expiry">
      {{ expired ? t('runners.pairing.expired') : t('runners.pairing.expiresIn', { time: mmss }) }}
    </p>
    <template v-if="!expired">
      <div class="text-body-2 font-weight-medium mb-1">{{ t('runners.pairing.newMachine') }}</div>
      <div class="pairing__cmd">
        <code data-testid="pairing-install-cmd">{{ commands.install }}</code>
        <v-btn size="small" variant="text" :icon="copied === 'install' ? 'mdi-check' : 'mdi-content-copy'" :aria-label="t('runners.copy')" data-testid="pairing-copy-install" @click="copy('install', commands.install)" />
      </div>
      <div class="text-body-2 font-weight-medium mt-3 mb-1">{{ t('runners.pairing.installed') }}</div>
      <div class="pairing__cmd">
        <code data-testid="pairing-pair-cmd">{{ commands.pair }}</code>
        <v-btn size="small" variant="text" :icon="copied === 'pair' ? 'mdi-check' : 'mdi-content-copy'" :aria-label="t('runners.copy')" data-testid="pairing-copy-pair" @click="copy('pair', commands.pair)" />
      </div>
      <p class="text-caption text-medium-emphasis mt-3 mb-0">{{ t('runners.pairing.after') }}</p>
      <p v-if="infra" class="text-caption text-medium-emphasis mt-2 mb-0" data-testid="pairing-infra-hint">{{ t(infra === 'also' ? 'runners.pairing.infraHint' : 'runners.pairing.infraOnly') }}</p>
    </template>
  </div>
</template>

<style scoped>
.pairing__code { font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 2rem; letter-spacing: .12em; text-align: center; font-weight: 600; padding: 8px 0; user-select: all; }
.pairing__code--expired { text-decoration: line-through; opacity: .5; }
.pairing__cmd { display: flex; align-items: flex-start; gap: 4px; background: rgba(var(--v-theme-on-surface), .05); border-radius: 6px; padding: 8px 4px 8px 12px; min-width: 0; }
.pairing__cmd code { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; font-size: .8125rem; line-height: 1.5; padding-top: 6px; }
</style>
